import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { physical, realDisk, under } from "./disk.ts";

const run = promisify(execFile);
// Only inspect objects (never checkout, smudge or convert). Disable configured
// helpers even for plumbing, and deny transports on Git without lazy-fetch control.
// `log.diffMerges=remerge` would run a merge driver, and `cc` prints other records.
const flags = ["--no-pager", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false", "-c", "log.diffMerges=separate", "-c", "log.follow=false", "-c", "diff.submodule=short"];
function gitOptions(cwd: string, signal: AbortSignal) {
	const inherited = Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key));
	const env = { ...Object.fromEntries(inherited), GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };
	return { cwd, signal, env, killSignal: "SIGKILL" as const };
}
const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-abbrev", "--no-renames", "--raw", "-z"];

const unix = (text: string) => text.replaceAll("\r\n", "\n");

interface Entry {
	mode: string;
	oid: string;
}

interface Change {
	after?: Entry;
}

function diskEntry(path: string) {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
		return undefined;
	}
}

/** Parse NUL-delimited raw records, never Git's quoted display paths. */
function* changes(raw: string): Generator<[string, Change]> {
	const fields = raw.split("\0");
	for (let i = 0; i < fields.length - 1;) {
		const [, newMode, , newId] = fields[i++]!.trim().slice(1).split(" ");
		const path = fields[i++]!;
		const after = newMode === "000000" ? undefined : { mode: newMode!, oid: newId! };
		yield [path, { after }];
	}
}

/** One process per repository, including when reading a config or a link discovers more blobs. */
function blobReader(options: ReturnType<typeof gitOptions>) {
	const child = spawn("git", [...flags, "cat-file", "--batch"], { ...options, stdio: ["pipe", "pipe", "ignore"] });
	child.on("error", (error) => child.stdout.destroy(error));
	child.stdin.on("error", (error) => child.stdout.destroy(error));
	const chunks = child.stdout[Symbol.asyncIterator]();
	let buffer = Buffer.alloc(0);
	async function more() {
		const chunk = await chunks.next();
		if (chunk.done) throw new Error("incomplete git cat-file response");
		buffer = Buffer.concat([buffer, chunk.value]);
	}
	const cache = new Map<string, string>();
	return {
		close: () => child.kill("SIGKILL"),
		async read(oid: string) {
			const cached = cache.get(oid);
			if (cached !== undefined) return cached;
			child.stdin.write(`${oid}\n`);
			while (!buffer.includes(10)) await more();
			const start = buffer.indexOf(10) + 1;
			const [id, type, size] = buffer.toString("ascii", 0, start - 1).split(" ");
			if (id !== oid || type !== "blob" || !size) throw new Error("missing base blob");
			const end = start + Number(size);
			while (buffer.length <= end) await more();
			const text = buffer.toString("utf8", start, end);
			buffer = buffer.subarray(end + 1);
			cache.set(oid, text);
			return text;
		},
	};
}

export interface Instruction {
	text: string;
	/** Canonical identity, including links that exist only in the base. */
	key: string;
	base: boolean;
	version?: string;
}

export interface BaseTree {
	sha: string;
	include(paths: string[]): Promise<void>;
	read(path: string): Promise<Instruction | undefined>;
	changed(path: string): Promise<boolean>;
	markdown(dir: string): Promise<Map<string, Instruction>>;
	/** Asked after the reads, with every path they loaded: a file the branch changed and the base moved, removed or stopped loading. Which text succeeds it is a guess, so none is made. */
	conflict(files: string[], dirs: string[], loaded: Set<string>): Promise<string | undefined>;
	close(): void;
}

/** A read-only union of the fetched tree and disk. Only paths used by the session are opened. */
export async function openTree(root: string, ref: string, signal: AbortSignal): Promise<BaseTree | string> {
	const options = gitOptions(root, signal);
	const git = async (...args: string[]) => (await run("git", [...flags, ...args], { ...options, maxBuffer: 64 * 1024 * 1024 })).stdout;
	const sha = (await git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).catch((error) => {
		if (error.code === 1) return "";
		throw error;
	})).trim();
	if (!sha) return "ref unavailable";
	const fork = (await git("merge-base", "HEAD", sha).catch((error) => {
		if (error.code === 1) return "";
		throw error;
	})).trim();
	if (!fork) return "no merge base";
	const rel = (path: string) => relative(root, path).split(sep).join("/");
	const original = new Map<string, Entry>(), delta = new Map<string, Change>();
	const added = new Map<string, Set<string>>(), indexed = new Set<string>();
	// Start with just instruction paths. A new layer config or link can extend the
	// index, without walking the repository's source tree on every startup.
	async function include(paths: string[]) {
		const extra = [...new Set(paths)].filter((path) => ![...indexed].some((dir) => under(path, dir)));
		if (!extra.length) return;
		const specs = extra.map((path) => rel(path) || ".");
		const [listing, raw] = await Promise.all([
			git("ls-tree", "-rz", fork, "--", ...specs),
			fork === sha ? "" : git("diff-tree", ...diffFlags, "--no-commit-id", "-r", fork, sha, "--", ...specs),
		]);
		for (const path of extra) indexed.add(path);
		for (const line of listing.split("\0")) {
			if (!line) continue;
			const tab = line.indexOf("\t"), [mode, , oid] = line.slice(0, tab).split(" ");
			original.set(line.slice(tab + 1), { mode: mode!, oid: oid! });
		}
		for (const [path, change] of changes(raw)) {
			delta.set(path, change);
			if (!change.after) continue;
			let dir = root;
			for (const part of path.split("/")) {
				if (!added.has(dir)) added.set(dir, new Set());
				added.get(dir)!.add(part);
				dir = join(dir, part);
			}
		}
	}
	const current = (name: string) => delta.has(name) ? delta.get(name)!.after : original.get(name);
	let blobs: ReturnType<typeof blobReader> | undefined;
	const blob = (oid: string) => (blobs ??= blobReader(options)).read(oid);
	const decisions = new Map<string, boolean>();
	const history = new Map<string, Set<string>>();
	let scanned = 0;
	async function scanHistory() {
		if (scanned < indexed.size) {
			const paths = [...indexed].slice(scanned).map((path) => rel(path) || ".");
			scanned = indexed.size;
			const versions = await git("log", ...diffFlags, "--format=", "--reverse", "--full-history", "-m", `${fork}..${sha}`, "--", ...paths);
			for (const [path, { after }] of changes(versions)) {
				if (!history.has(path)) history.set(path, new Set());
				history.get(path)!.add(after ? `${after.mode}:${after.oid}` : "");
			}
		}
	}
	async function changed(path: string): Promise<boolean> {
		const name = rel(path);
		if (decisions.has(name)) return decisions.get(name)!;
		const stat = diskEntry(path);
		// On a case-insensitive volume AGENTS.MD can alias AGENTS.md. Only
		// the spelling on disk counts as an untracked file.
		if (stat && !original.has(name) && !readdirSync(dirname(path)).includes(basename(path))) return false;
		const text = stat?.isSymbolicLink() ? readlinkSync(path) : realDisk.read(path);
		const hash = (body: string) => createHash(sha.length === 64 ? "sha256" : "sha1").update(`blob ${Buffer.byteLength(body)}\0`).update(body).digest("hex");
		const mode = stat?.isSymbolicLink() ? "120000" : stat && (stat.mode & 0o111) ? "100755" : "100644";
		const entry = original.get(name);
		// Git may write CRLF to disk for a blob with LF (core.autocrlf): line endings alone are no change.
		const versions = text === undefined ? [""] : [text, ...(text.includes("\r\n") ? [unix(text)] : [])].map((body) => `${mode}:${hash(body)}`);
		let own = !versions.includes(entry ? `${entry.mode}:${entry.oid}` : "");
		// Only versions introduced after the fork count. A deletion is a version too.
		if (own && fork !== sha) {
			await scanHistory();
			own = !versions.some((version) => history.get(name)?.has(version));
		}
		decisions.set(name, own);
		return own;
	}

	// Resolve one component at a time: a gitlink or a link leaving this repository
	// switches to the checkout, never to a tree in some other repository.
	async function locate(path: string, depth = 0, request = path): Promise<{ path: string; disk: boolean } | undefined> {
		if (depth > 32) return undefined;
		const parts = relative(root, path).split(sep);
		let here = root;
		for (const [index, part] of parts.entries()) {
			here = join(here, part);
			const name = rel(here), entry = current(name);
			if (entry?.mode === "160000" || original.get(name)?.mode === "160000") return { path, disk: true };
			const last = index === parts.length - 1;
			if (!last && entry?.mode !== "120000" && !diskEntry(here)?.isSymbolicLink()) continue;
			if (await changed(here)) return { path, disk: true };
			if (entry?.mode === "120000") {
				const link = await blob(entry.oid);
				const target = resolve(dirname(here), link, ...parts.slice(index + 1));
				if (isAbsolute(link) || !under(target, root)) return { path: request, disk: true };
				await include([join(root, relative(root, target).split(sep)[0]!)]);
				return locate(target, depth + 1, request);
			}
		}
		return { path, disk: false };
	}
	async function read(path: string): Promise<Instruction | undefined> {
		const found = await locate(path);
		if (!found) return;
		const key = found.path, name = rel(key), entry = current(name);
		const text = found.disk ? realDisk.read(key) : entry ? await blob(entry.oid) : undefined;
		if (text === undefined) return;
		if (found.disk) return { text, key: physical(key), base: false };
		const disk = realDisk.read(path);
		const version = disk === undefined || unix(text) !== unix(disk) ? `Version of ${ref} at ${sha.slice(0, 7)}; the copy on disk differs.\n` : undefined;
		return { text, key, base: true, version };
	}
	async function markdown(dir: string) {
		const files = new Map<string, Instruction>(), seen = new Set<string>();
		async function walk(folder: string) {
			const found = await locate(folder);
			if (!found) return;
			const key = found.disk ? physical(found.path) : found.path;
			if (seen.has(key)) return;
			seen.add(key);
			const names = new Set(found.disk ? [] : added.get(found.path));
			if (realDisk.kind(found.path) === "dir") for (const name of readdirSync(found.path)) names.add(name);
			for (const name of [...names].sort((a, b) => a.localeCompare(b, "en"))) {
				const path = join(folder, name), child = await locate(path);
				if (!child) continue;
				const asFile = !child.disk && current(rel(child.path));
				if (!asFile && (added.has(child.path) || realDisk.kind(child.path) === "dir")) await walk(path);
				else if (name.endsWith(".md")) {
					const file = await read(path);
					if (file) files.set(path, file);
				}
			}
		}
		await walk(dir);
		return files;
	}
	/** What the checkout itself loads of these: each file by its own name and by the one its links lead to, and every folder they lie in. */
	function onDisk(files: string[], dirs: string[]) {
		const found = new Set<string>(), folders = new Set(dirs), seen = new Set<string>();
		function visit(path: string) {
			const real = physical(path), kind = realDisk.kind(real);
			if (!under(real, root)) return;
			if (kind === "file") for (const name of [path, real]) found.add(name);
			if (kind !== "dir" || seen.has(real)) return;
			seen.add(real);
			folders.add(real);
			for (const name of readdirSync(real)) if (name.endsWith(".md") || realDisk.kind(join(real, name)) === "dir") visit(join(real, name));
		}
		for (const path of [...files, ...dirs]) visit(path);
		return { found, folders };
	}
	const inSubmodule = (name: string) => name.split("/").some((_, i, parts) => [original.get(parts.slice(0, i).join("/")), current(parts.slice(0, i).join("/"))].some((entry) => entry?.mode === "160000"));
	async function conflict(files: string[], dirs: string[], loaded: Set<string>) {
		const { found, folders } = onDisk(files, dirs);
		await include([...found].map((path) => join(root, rel(path).split("/")[0]!)));
		const own: string[] = [];
		for (const path of found) if (!inSubmodule(rel(path)) && await changed(path)) own.push(path);
		if (!own.length) return undefined;
		if (fork !== sha) await scanHistory();
		// A linked rule folder is listed under its own name, its files under the target's.
		for (const dir of dirs) {
			const target = await locate(dir);
			if (target) folders.add(target.path);
		}
		const listed = new Set([...files, ...found]);
		const counts = (path: string) => listed.has(path) || (path.endsWith(".md") && [...folders].some((dir) => under(path, dir)));
		const isLink = (entry: Entry | undefined) => entry?.mode === "120000";
		let touched: Set<string> | undefined, gone: string | undefined;
		const branchHad = async (name: string) => original.has(name) || (touched ??= new Set((await git("log", ...diffFlags.filter((flag) => flag !== "--raw"), "--name-only", "--format=", `${sha}..HEAD`, "--", ...[...indexed].map((path) => rel(path) || "."))).split("\0"))).has(name);
		for (const name of new Set([...delta.keys(), ...history.keys()])) {
			const path = join(root, name), entry = current(name), stat = diskEntry(path);
			if ((entry && (!isLink(entry) || isLink(original.get(name)))) || !counts(path)) continue;
			if (stat && !(isLink(entry) && stat.isSymbolicLink()) && await changed(path)) return `${name}, which the base moved or removed`;
			// Gone here too: any file the branch changed may hold its text. One the base added and moved since the fork was never the branch's.
			if (!stat && !gone && await branchHad(name)) gone = name;
		}
		if (gone) return `${gone}, which the base moved or removed`;
		const lost = own.find((path) => !loaded.has(path));
		return lost && `${rel(lost)}, which the base no longer loads`;
	}
	return { sha, include, read, changed, markdown, conflict, close: () => blobs?.close() };
}

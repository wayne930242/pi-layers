import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { physical, realDisk, under } from "./disk.ts";
import { markdownFiles } from "./rules.ts";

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

export interface GitCall {
	env?: Record<string, string>;
	input?: string;
	/** Without `--literal-pathspecs`, which some commands refuse. */
	pathspecs?: true;
	/** Exit codes that are answers, not failures. */
	answers?: number[];
}

/** One Git call for writing to `agents/next`, under the same protections as the reads. */
export async function runGit(cwd: string, signal: AbortSignal, args: string[], call: GitCall = {}): Promise<{ code: number; out: string }> {
	const { env, ...options } = gitOptions(cwd, signal);
	const running = run("git", [...(call.pathspecs ? flags.filter((flag) => flag !== "--literal-pathspecs") : flags), ...args], { ...options, env: { ...env, ...call.env }, maxBuffer: 64 * 1024 * 1024 });
	// Git may exit without reading its input; its exit code then says why.
	running.child.stdin!.on("error", () => undefined).end(call.input ?? "");
	try {
		return { code: 0, out: (await running).stdout };
	} catch (error) {
		const { code, stdout } = error as { code?: unknown; stdout?: string };
		if (typeof code === "number" && call.answers?.includes(code)) return { code, out: stdout ?? "" };
		throw error;
	}
}

const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-abbrev", "--no-renames", "--raw", "-z"];

export const unix = (text: string) => text.replaceAll("\r\n", "\n");

interface Entry {
	mode: string;
	oid: string;
}

interface Change {
	after?: Entry;
}

const LINK = "120000", SUBMODULE = "160000";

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

/** One file as a session would load it: the name it loads under, the file its links lead to, and its content as Git ids. */
export interface Loaded {
	path: string;
	key: string;
	/** More than one for a text with CRLF, which Git may have written for a blob with LF (core.autocrlf). */
	ids: string[];
	/** Only for a file on disk; a blob is read when it is needed. */
	text?: string;
}

/** The files of the fork, of the base, or of the checkout, links followed. */
export interface View {
	file(path: string): Promise<Loaded | undefined>;
	/** Every Markdown file below a rule folder, in load order. */
	markdown(dir: string): Promise<Loaded[]>;
}

/** A side Git holds. */
export interface TreeView extends View {
	/** The path a file of this name has, or will have, with the links of its folders followed; undefined where that is outside this repository's tree. */
	real(path: string): Promise<string | undefined>;
	/** Every folder of the repository that a rule folder leads to, links followed. */
	folders(dir: string): Promise<string[]>;
}

export interface Trees {
	sha: string;
	fork: TreeView;
	base: TreeView;
	disk: View;
	include(paths: string[]): Promise<void>;
	text(file: Loaded): Promise<string>;
	/** What Git has for a file of this repository, without following links. */
	at(side: "fork" | "base", path: string): Entry | undefined;
	/** The ids a path had in the base after the fork, other than the fork's own; "" stands for its absence. */
	history(path: string): Promise<ReadonlySet<string>>;
	/** Whether a file on disk differs from the fork only by what the base had after it, in its text and in every link on the way to it. */
	landed(file: Loaded): Promise<boolean>;
	/** Files that could load, which the base added after the fork and has no more, and which a commit of this branch touched as well. */
	dropped(loadable: (path: string) => boolean): Promise<string[]>;
	close(): void;
}

export const isLink = (entry: Entry | undefined) => entry?.mode === LINK;

/** The fetched base, the commit this branch left it at, and the checkout. Only paths used by the session are opened. */
export async function openTrees(root: string, ref: string, signal: AbortSignal): Promise<Trees | string> {
	const options = gitOptions(root, signal);
	const git = async (...args: string[]) => (await run("git", [...flags, ...args], { ...options, maxBuffer: 64 * 1024 * 1024 })).stdout;
	const orNothing = (error: { code?: unknown }) => {
		if (error.code === 1) return "";
		throw error;
	};
	const sha = (await git("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).catch(orNothing)).trim();
	if (!sha) return "ref unavailable";
	const forkSha = (await git("merge-base", "HEAD", sha).catch(orNothing)).trim();
	if (!forkSha) return "no merge base";
	const rel = (path: string) => relative(root, path).split(sep).join("/");
	const original = new Map<string, Entry>(), current = new Map<string, Entry>(), indexed = new Set<string>();
	let blobs: ReturnType<typeof blobReader> | undefined;
	const blob = (oid: string) => (blobs ??= blobReader(options)).read(oid);
	const id = (body: string) => createHash(sha.length === 64 ? "sha256" : "sha1").update(`blob ${Buffer.byteLength(body)}\0`).update(body).digest("hex");

	// Start with just instruction paths. A new layer config or link can extend the
	// index, without walking the repository's source tree on every startup.
	async function include(paths: string[]) {
		const extra = [...new Set(paths)].filter((path) => ![...indexed].some((dir) => under(path, dir)));
		if (!extra.length) return;
		const specs = extra.map((path) => rel(path) || ".");
		const [listing, raw] = await Promise.all([
			git("ls-tree", "-rz", forkSha, "--", ...specs),
			forkSha === sha ? "" : git("diff-tree", ...diffFlags, "--no-commit-id", "-r", forkSha, sha, "--", ...specs),
		]);
		for (const path of extra) indexed.add(path);
		for (const line of listing.split("\0")) {
			if (!line) continue;
			const tab = line.indexOf("\t"), [mode, , oid] = line.slice(0, tab).split(" ");
			const name = line.slice(tab + 1), entry = { mode: mode!, oid: oid! };
			original.set(name, entry);
			current.set(name, entry);
		}
		for (const [name, { after }] of changes(raw)) {
			if (after) current.set(name, after);
			else current.delete(name);
		}
		forkView.reset();
		baseView.reset();
	}

	function fromDisk(path: string, file = path): Loaded | undefined {
		const text = realDisk.read(file);
		if (text === undefined) return undefined;
		return { path, key: physical(file), text, ids: [...new Set([text, unix(text)])].map(id) };
	}

	function treeView(entries: Map<string, Entry>): TreeView & { reset(): void } {
		let folders: Map<string, Set<string>> | undefined;
		function children(name: string) {
			if (!folders) {
				folders = new Map();
				for (const file of entries.keys()) {
					const parts = file.split("/");
					for (let i = 0; i < parts.length; i++) {
						const parent = parts.slice(0, i).join("/");
						if (!folders.has(parent)) folders.set(parent, new Set());
						folders.get(parent)!.add(parts[i]!);
					}
				}
			}
			return folders.get(name);
		}
		// Resolve one component at a time. A submodule and a link leaving this
		// repository lead to the disk, never to a tree in some other repository.
		async function locate(path: string, depth = 0): Promise<{ path: string; entry?: Entry; disk?: boolean } | undefined> {
			if (depth > 32) return undefined;
			const parts = relative(root, path).split(sep).filter(Boolean);
			let here = root;
			for (const [index, part] of parts.entries()) {
				here = join(here, part);
				const entry = entries.get(rel(here));
				if (entry?.mode === SUBMODULE) return existsSync(join(here, ".git")) ? { path, disk: true } : undefined;
				if (isLink(entry)) {
					const link = await blob(entry!.oid), target = resolve(dirname(here), link, ...parts.slice(index + 1));
					if (isAbsolute(link) || !under(target, root)) return { path: target, disk: true };
					await include([join(root, relative(root, target).split(sep)[0]!)]);
					return locate(target, depth + 1);
				}
				if (entry) return index === parts.length - 1 ? { path, entry } : undefined;
			}
			return children(rel(path)) ? { path } : undefined;
		}
		async function real(path: string, depth = 0): Promise<string | undefined> {
			if (depth > 32 || !under(path, root)) return undefined;
			const parts = relative(root, path).split(sep).filter(Boolean);
			let here = root;
			for (const [index, part] of parts.entries()) {
				here = join(here, part);
				const entry = entries.get(rel(here));
				if (entry?.mode === SUBMODULE) return undefined;
				if (!isLink(entry)) continue;
				const link = await blob(entry!.oid), target = resolve(dirname(here), link, ...parts.slice(index + 1));
				if (isAbsolute(link) || !under(target, root)) return undefined;
				await include([join(root, relative(root, target).split(sep)[0]!)]);
				return real(target, depth + 1);
			}
			return path;
		}
		return {
			real,
			reset: () => { folders = undefined; },
			async file(path) {
				const found = await locate(path);
				if (found?.entry) return { path, key: found.path, ids: [found.entry.oid] };
				// A link out of the repository can be broken here: the checkout's own file then stands in.
				return found?.disk ? fromDisk(path, found.path) ?? fromDisk(path) : undefined;
			},
			folders: async (dir) => [...(await read(dir)).seen],
			markdown: async (dir) => (await read(dir)).files,
		};
		async function read(dir: string) {
			const files: Loaded[] = [], seen = new Set<string>();
			async function walk(folder: string) {
				const found = await locate(folder);
				if (!found || found.entry || seen.has(found.path)) return;
				seen.add(found.path);
				if (found.disk) {
					for (const file of markdownFiles(found.path)) files.push(fromDisk(join(folder, relative(found.path, file)), file)!);
					return;
				}
				for (const name of [...children(rel(found.path)) ?? []].sort((a, b) => a.localeCompare(b, "en"))) {
					const path = join(folder, name), child = await locate(join(found.path, name));
					if (child?.entry && name.endsWith(".md")) files.push({ path, key: child.path, ids: [child.entry.oid] });
					else if (child?.disk && realDisk.kind(child.path) === "file") files.push(...(name.endsWith(".md") ? [fromDisk(path, child.path)!] : []));
					else await walk(path);
				}
			}
			await walk(dir);
			return { files: files.filter(Boolean), seen };
		}
	}
	const forkView = treeView(original), baseView = treeView(current);
	const disk: View = {
		file: async (path) => fromDisk(path),
		markdown: async (dir) => markdownFiles(dir).flatMap((path) => fromDisk(path) ?? []),
	};

	/** The links on disk on the way from a name to its file, with their content as Git ids. */
	function linksTo(path: string): [string, string[]][] {
		const found: [string, string[]][] = [];
		let here = root, rest = under(path, root) ? rel(path).split("/") : [];
		while (rest.length && found.length < 32) {
			here = join(here, rest.shift()!);
			let link: string;
			try {
				link = readlinkSync(here);
			} catch {
				continue;
			}
			found.push([here, [id(link)]]);
			const target = resolve(dirname(here), link);
			if (!under(target, root)) break;
			rest = [...rel(target).split("/").filter(Boolean), ...rest];
			here = root;
		}
		return found;
	}

	const past = new Map<string, Set<string>>();
	let scanned = 0;
	async function scan() {
		if (scanned === indexed.size || forkSha === sha) return;
		const paths = [...indexed].slice(scanned).map((path) => rel(path) || ".");
		scanned = indexed.size;
		const versions = await git("log", ...diffFlags, "--format=", "--reverse", "--full-history", "-m", `${forkSha}..${sha}`, "--", ...paths);
		for (const [name, { after }] of changes(versions)) {
			if (!past.has(name)) past.set(name, new Set());
			// A merge lists what differs from either parent, the fork's version too.
			if (!after || after.oid !== original.get(name)?.oid) past.get(name)!.add(after?.oid ?? "");
		}
	}
	async function history(path: string) {
		await scan();
		return past.get(rel(path)) ?? new Set<string>();
	}
	return {
		sha, fork: forkView, base: baseView, disk, include,
		text: async (file) => file.text ?? blob(file.ids[0]!),
		at: (side, path) => (side === "fork" ? original : current).get(rel(path)),
		history,
		async landed(file) {
			const links = linksTo(file.path);
			await include(links.map(([path]) => join(root, relative(root, path).split(sep)[0]!)));
			let later = false;
			for (const [path, ids] of [...links, ...(under(file.key, root) ? [[file.key, file.ids] as const] : [])]) {
				if (ids.includes(original.get(rel(path))?.oid ?? "")) continue;
				const versions = await history(path);
				if (!ids.some((version) => versions.has(version))) return false;
				later = true;
			}
			return later;
		},
		async dropped(loadable) {
			await scan();
			const gone = [...past.keys()].filter((name) => loadable(join(root, name)) && !original.has(name) && !current.has(name) && !existsSync(join(root, name)));
			if (!gone.length) return [];
			const own = await git("log", ...diffFlags.filter((flag) => flag !== "--raw"), "--name-only", "--format=", `${sha}..HEAD`, "--", ...gone);
			const touched = new Set(own.split("\0"));
			return gone.filter((name) => touched.has(name)).map((name) => join(root, name));
		},
		close: () => blobs?.close(),
	};
}

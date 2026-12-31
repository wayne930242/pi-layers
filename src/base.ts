import { basename, dirname, join, relative, sep } from "node:path";
import { isLink, openTrees, unix, type Instruction, type Loaded, type Trees, type View } from "./base-tree.ts";
import { checkoutOf, logicalOf } from "./checkout.ts";
import { missingPaths, ruleSources, type ContextFile } from "./context.ts";
import { ancestors, physical, realDisk, under } from "./disk.ts";
import { DEFAULT_RULES, parseLayerConfig, type LayerConfig, type PathField } from "./layer-config.ts";
import { innerLayers, LAYER_FILE, layerCandidates, type Layer } from "./resolver.ts";
import { distinctDirs, loadRules } from "./rules.ts";
import type { Snapshot } from "./snapshot.ts";
import { isTrusted } from "./trust.ts";

export const names = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

export interface Repository {
	root: string;
	logical: string;
	folders: string[];
	outer: string[];
	candidates: string[];
	app: boolean;
}

export interface Instructions {
	status: string[];
	/** Only folders explicitly present here replace pi's entry. Undefined removes it. */
	folders: Map<string, ContextFile | undefined>;
	context: Map<string, string | undefined>;
	keys: Map<string, string>;
	/** The plain text of each context file, for an edit; without the line about its version. */
	texts?: Map<string, string>;
	rules?: Map<string, Map<string, Instruction>>;
}

/** Only a session in a linked worktree, or in a submodule of one, reads a base. */
export function inWorktree(s: Snapshot): boolean {
	let checkout = checkoutOf(s.resolution.location.physical, realDisk);
	while (checkout.kind === "submodule") checkout = checkoutOf(dirname(checkout.root), realDisk);
	return checkout.kind === "linked";
}

function repositories(s: Snapshot, appTrusted: boolean): Repository[] {
	const { location, app } = s.resolution;
	if (!appTrusted || !app || s.untrusted.some((l) => l.root === app.root) || !inWorktree(s)) return [];
	const repos = new Map<string, Repository>();
	const physicalChain = new Set(ancestors(location.physical));
	const seen = new Set<string>();
	for (const dir of layerCandidates(location.physical).reverse()) {
		const place = checkoutOf(dir, realDisk);
		if (place.kind === "none") continue;
		const root = place.root, logical = logicalOf(root, realDisk);
		const inner = [...repos.values()].find((repo) => repo.logical === logical);
		const outer = inner && inner.root !== root;
		if (outer && physicalChain.has(dir)) inner.outer.push(dir);
		const logicalRoot = logicalOf(dir, realDisk);
		if (seen.has(logicalRoot)) continue;
		seen.add(logicalRoot);
		if (s.untrusted.some((l) => l.root === dir)) continue;
		if (root !== app.root && !isTrusted(s.trust, root, logical)) continue;
		const item = repos.get(root) ?? { root, logical, app: root === app.root, folders: [], outer: [], candidates: [] };
		repos.set(root, item);
		if (!outer && physicalChain.has(dir)) item.folders.unshift(dir);
		const refused = !s.trusted.some((layer) => layer.root === dir) && s.resolution.warnings.some((w) => w.path === join(dir, LAYER_FILE));
		if (!refused && isTrusted(s.trust, dir, logicalRoot)) item.candidates.unshift(dir);
	}
	return [...repos.values()].filter((repo) => repo.folders.length || repo.candidates.length);
}

/** The instruction fields of one version of a layer.json. Without the file nothing is listed. */
interface Fields {
	rules: string[];
	context: string[];
	declared: PathField[];
}

const fieldsOf = (config: LayerConfig | undefined): Fields => config ?? { rules: [], context: [], declared: [] };

/** What each side added to or removed from a list since the fork, applied to the base's. */
function mergeLists(fork: Fields, base: Fields, disk: Fields, field: "rules" | "context") {
	const same = (a: Fields, b: Fields) => a.declared.includes(field) === b.declared.includes(field) && a[field].join("\0") === b[field].join("\0");
	if (same(disk, fork) || same(disk, base)) return base;
	if (same(base, fork)) return disk;
	const list = [...base[field].filter((name) => disk[field].includes(name) || !fork[field].includes(name)), ...disk[field].filter((name) => !fork[field].includes(name) && !base[field].includes(name))];
	return { ...fieldsOf(undefined), [field]: list, declared: [field] } satisfies Fields;
}

const scope = (root: string, fields: Fields) => [...fields.context, ...fields.rules].map((name) => join(root, name.split("/")[0]!));
const RULES = "rule ", CONTEXT = "context ", FOLDER = "folder ";

/** Every file of one side at a place where some side loads instructions, by what it is loaded as. */
type Loads = Map<string, Loaded>;

/** The default AGENTS.md of a layer must not undo pi's choice of an override or sibling. */
export const leftToPi = (repo: Pick<Repository, "folders">, fields: Pick<Fields, "declared">, path: string) => !fields.declared.includes("context") && repo.folders.includes(dirname(path));

/** The places are the same for every side: whether a file is listed is merged with the lists, and must not look like the file coming or going. */
export async function loadsOf(view: View, repo: Repository, contexts: Iterable<string>, dirs: Iterable<string>): Promise<Loads> {
	const files: Loads = new Map();
	for (const dir of repo.folders) {
		for (const path of names.map((name) => join(dir, name))) {
			const file = await view.file(path);
			if (!file) continue;
			files.set(FOLDER + dir, file);
			break;
		}
	}
	for (const path of contexts) {
		const file = await view.file(path);
		if (file) files.set(CONTEXT + path, file);
	}
	for (const dir of dirs) for (const file of await view.markdown(dir)) files.set(RULES + file.path, file);
	return files;
}

const contextPaths = (repo: Repository, layers: Map<string, Fields>) => new Set([...layers].flatMap(([root, fields]) => fields.context.map((name) => join(root, name)).filter((path) => !leftToPi(repo, fields, path))));
const ruleDirs = (repo: Repository, layers: Map<string, Fields>) => new Set([...(repo.app ? DEFAULT_RULES.map((dir) => join(repo.root, dir)) : []), ...[...layers].flatMap(([root, fields]) => fields.rules.map((name) => join(root, name)))]);
/** Whether these lists load what the slot names. The file pi picks in a folder needs no list. */
const listedBy = (repo: Repository, layers: Map<string, Fields>) => {
	const contexts = contextPaths(repo, layers), dirs = [...ruleDirs(repo, layers)];
	return (slot: string) => slot.startsWith(FOLDER) || contexts.has(slot.slice(CONTEXT.length)) || dirs.some((dir) => under(slot.slice(RULES.length), dir));
};

const sameText = (a: Loaded, ids: Iterable<string>) => [...ids].some((id) => a.ids.includes(id));
const sameFile = (a: Loaded | undefined, b: Loaded | undefined) => a && b ? a.key === b.key && sameText(a, b.ids) : a === b;
const inOrder = (a: string, b: string) => {
	const left = a.split(sep), right = b.split(sep), at = left.findIndex((part, i) => part !== right[i]);
	return at < 0 ? -1 : (left[at] ?? "").localeCompare(right[at] ?? "", "en");
};

interface RepositoryRead extends Omit<Instructions, "status" | "rules" | "texts"> {
	sha: string;
	layers: Map<string, Layer>;
	texts: Map<string, string>;
	rules: Map<string, Map<string, Instruction>>;
}

/**
 * What one repository's base gives, or why it gives nothing.
 *
 * Three sides are compared by what a session would load from them: the fork, the base and the checkout. How a file came to load (a rename, a link, another list in layer.json) does not matter, so no
 * such change has to be recognised. A side that differs from the fork has changed the file; the branch's change wins over the base's.
 */
async function readRepository(s: Snapshot, repo: Repository, ref: string, signal: AbortSignal): Promise<RepositoryRead | string> {
	const trees = await openTrees(repo.root, ref, signal);
	if (typeof trees === "string") return trees;
	const inDisk = new Map(s.resolution.layers.map((l) => [l.root, l]));
	try {
		await trees.include([
			...repo.folders.flatMap((dir) => names.map((name) => join(dir, name))),
			...repo.candidates.map((root) => join(root, ".pi")),
			...s.trusted.filter((layer) => repo.candidates.includes(layer.root)).flatMap((layer) => scope(layer.root, layer.config)),
			...(repo.app ? [join(repo.root, ".agents")] : []),
		]);
		const lists = { fork: new Map<string, Fields>(), base: new Map<string, Fields>(), disk: new Map<string, Fields>(), merged: new Map<string, Fields>() };
		for (const root of repo.candidates) {
			const parsed = async (view: View) => {
				const file = await view.file(join(root, LAYER_FILE));
				return file && parseLayerConfig(await trees.text(file), root);
			};
			const base = await parsed(trees.base), fork = await parsed(trees.fork);
			if (base && "error" in base) return `${join(root, LAYER_FILE)}: ${base.error}`;
			const sides = [fieldsOf(fork && "config" in fork ? fork.config : undefined), fieldsOf(base?.config), fieldsOf(inDisk.get(root)?.config)] as const;
			const rules = mergeLists(...sides, "rules"), context = mergeLists(...sides, "context");
			[lists.fork, lists.base, lists.disk].forEach((side, i) => side.set(root, sides[i]!));
			lists.merged.set(root, { rules: rules.rules, context: context.context, declared: [...rules.declared.filter((f) => f === "rules"), ...context.declared.filter((f) => f === "context")] });
		}
		const sides = [lists.fork, lists.base, lists.disk];
		await trees.include(sides.flatMap((side) => [...side].flatMap(([root, fields]) => scope(root, fields))));
		const contexts = new Set(sides.flatMap((side) => [...contextPaths(repo, side)])), dirs = new Set(sides.flatMap((side) => [...ruleDirs(repo, side)]));
		const disk = await loadsOf(trees.disk, repo, contexts, dirs);
		await trees.include([...disk.values()].filter((file) => under(file.key, repo.root)).map((file) => join(repo.root, relative(repo.root, file.key).split(sep)[0]!)));
		const fork = await loadsOf(trees.fork, repo, contexts, dirs), base = await loadsOf(trees.base, repo, contexts, dirs);

		/** Whether the branch wrote this text, rather than the fork or a later commit of the base. */
		const written = async (file: Loaded) => !sameText(file, [trees.at("fork", file.key)?.oid ?? ""]) && !sameText(file, await trees.history(file.key));
		const own = new Map<string, Loaded | undefined>();
		for (const slot of new Set([...fork.keys(), ...disk.keys()])) {
			const f = fork.get(slot), b = base.get(slot), d = disk.get(slot);
			if (sameFile(d, f) || sameFile(d, b)) continue;
			// A change that landed is the base's by now, whatever became of it there.
			if (!d && (await trees.history(f!.key)).has("")) continue;
			if (d && b?.key === d.key && !(await written(d))) continue;
			// Where the fork had both files, the branch only stopped loading one: that has to have landed too.
			const uncovered = f && d && f.path !== d.path && (trees.at("fork", d.path) || realDisk.kind(f.path) === undefined);
			if (d && await trees.landed(d) && (!uncovered || (await trees.history(f.path)).has(""))) continue;
			own.set(slot, d);
		}
		const conflict = await conflictOf(repo, trees, { fork, base, disk }, lists, own);
		if (conflict) return `this branch changed ${conflict} (update the branch to read the base)`;

		const out: RepositoryRead = { sha: trees.sha, folders: new Map(), context: new Map(), keys: new Map(), texts: new Map(), layers: new Map(), rules: new Map() };
		const chosen = async (slot: string): Promise<Instruction | undefined> => {
			const file = own.has(slot) ? own.get(slot) : base.get(slot);
			if (!file) return undefined;
			// The name and the text are chosen apart: a file the branch wrote keeps its text under every name, and one it left alone has the base's.
			const here = physical(file.key) === file.key ? await trees.disk.file(file.key) : undefined;
			if (here && await written(here)) return { text: here.text!, key: file.key, base: false };
			const there = file.text === undefined || !under(file.key, repo.root) ? file : await trees.base.file(file.key) ?? file;
			const text = await trees.text(there);
			if (there.text !== undefined) return { text, key: file.key, base: false };
			const copy = realDisk.read(file.path);
			const version = copy === undefined || unix(text) !== unix(copy) ? `Version of ${ref} at ${trees.sha.slice(0, 7)}; the copy on disk differs.\n` : undefined;
			return { text, key: file.key, base: true, version };
		};
		const content = (path: string, file: Instruction) => {
			out.keys.set(path, file.key);
			out.texts.set(path, file.text);
			return (file.version ?? "") + file.text;
		};
		for (const dir of repo.folders) {
			const slot = FOLDER + dir, file = await chosen(slot);
			const path = (own.get(slot) ?? base.get(slot))?.path;
			out.folders.set(dir, file && { path: path!, content: content(path!, file) });
		}
		for (const [root, fields] of lists.merged) {
			const layer = inDisk.get(root);
			if (!layer && !fields.rules.length && !fields.context.length) continue;
			const logicalRoot = layer?.logicalRoot ?? logicalOf(root, realDisk), name = layer?.name ?? basename(logicalRoot);
			// Skills, prompts and servers name files and programs of the checkout.
			const resources = layer?.config ?? { name, skills: [], prompts: [], mcpServers: {}, declared: [] };
			const declared = [...resources.declared.filter((key) => key === "skills" || key === "prompts"), ...fields.declared];
			out.layers.set(root, { root, logicalRoot, name, viaLogical: !under(s.resolution.location.physical, root), config: { ...resources, ...fields, declared } });
			for (const path of fields.context.map((name) => join(root, name))) {
				const selected = out.folders.get(dirname(path)), file = await chosen(CONTEXT + path);
				if (leftToPi(repo, fields, path)) out.context.set(path, selected?.path === path ? selected.content : undefined);
				else out.context.set(path, file && content(path, file));
			}
		}
		for (const dir of ruleDirs(repo, lists.merged)) {
			const files = new Map<string, Instruction>();
			const paths = [...base.keys(), ...own.keys()].filter((slot) => slot.startsWith(RULES)).map((slot) => slot.slice(RULES.length)).filter((path) => under(path, dir));
			for (const path of [...new Set(paths)].sort(inOrder)) {
				const file = await chosen(RULES + path);
				if (file) files.set(path, file);
			}
			out.rules.set(dir, files);
		}
		return out;
	} finally {
		trees.close();
	}
}

/**
 * A file the branch changed that the base moved, removed or stopped loading. Which file of the base succeeds it could only be guessed, and a wrong guess loads two versions or loses one, so the
 * repository then stays on disk.
 */
async function conflictOf(repo: Repository, trees: Trees, { fork, base, disk }: Record<"fork" | "base" | "disk", Loads>, lists: Record<"fork" | "base" | "disk" | "merged", Map<string, Fields>>, own: Map<string, Loaded | undefined>): Promise<string | undefined> {
	const inFork = listedBy(repo, lists.fork), inBase = listedBy(repo, lists.base), onDisk = listedBy(repo, lists.disk), inMerged = listedBy(repo, lists.merged);
	const kept = (path: string) => {
		const entry = trees.at("base", path);
		return entry !== undefined && !isLink(entry);
	};
	const named = (path: string, unlisted = kept(path)) => `${relative(repo.root, path).split(sep).join("/")}, which the base ${unlisted ? "no longer loads" : "moved or removed"}`;
	/** Its name is in use again: the base removed the file in between, or loads the fork's text under a new name. */
	const reused = async (f: Loaded, b: Loaded | undefined) => b?.key === f.key && !sameText(b, f.ids) && ((await trees.history(f.key)).has("") || (await Promise.all([...base].map(async ([other, file]) => {
		const before = fork.get(other);
		return !(before && sameText(before, f.ids)) && inMerged(other) && file.key !== f.key && (sameText(file, f.ids) || sameText(f, await trees.history(file.key)));
	}))).some(Boolean));
	// Only the branch lists it, and the base moved or removed it.
	for (const [slot, d] of disk) if (!own.has(slot) && onDisk(slot) && !inFork(slot) && !inBase(slot) && fork.has(slot) && !base.has(slot)) return named(d.key);
	for (const [slot, d] of own) {
		if (!onDisk(slot) && !inMerged(slot)) continue;
		const f = fork.get(slot), b = base.get(slot);
		// Another file of a folder may come first on either side. That alone moves nothing, as long as the base still has the one the fork loaded.
		const aside = slot.startsWith(FOLDER) && d && f && d.key !== f.key && kept(f.key);
		if (f && !aside && b?.key !== f.key && (!b || b.key !== d?.key)) return named(f.key);
		if (!d) continue;
		if (f && await reused(f, b)) return named(f.key, false);
		const before = trees.at("fork", d.key);
		const known = before ? !isLink(before) : [...await trees.history(d.key)].some(Boolean);
		if (known && !kept(d.key)) return named(d.key);
	}
	const added = [...own].filter(([slot, file]) => file && (onDisk(slot) || inMerged(slot)));
	if (!added.length) return undefined;
	const loads = (side: Loads, listed: (slot: string) => boolean, key: string) => [...side].some(([slot, file]) => file.key === key && listed(slot));
	// Gone on both sides: any file the branch wrote may hold its text now.
	for (const [slot, f] of fork) {
		if (!inFork(slot) || (disk.has(slot) && onDisk(slot))) continue;
		const b = base.get(slot);
		if (!b || !inBase(slot)) {
			// Only listed another way by now, on both sides.
			if (loads(disk, onDisk, f.key) && loads(base, inBase, f.key)) continue;
			return named(f.key);
		}
		if (b.key !== f.key) return named(f.key);
		if (await reused(f, b)) return named(f.key, false);
	}
	const places = Object.values(lists), dirs = places.flatMap((side) => [...ruleDirs(repo, side)]).flatMap((dir) => [dir, physical(dir)]);
	// A rule folder may hold a link to another folder. A link to one file does not make its folder a place for rules.
	const rulesOf = (side: Loads) => [...side.values()].filter((file) => side.get(RULES + file.path) === file);
	dirs.push(...rulesOf(disk).map((file) => physical(dirname(file.path))));
	for (const view of [trees.fork, trees.base]) for (const dir of new Set(places.flatMap((side) => [...ruleDirs(repo, side)]))) dirs.push(...await view.folders(dir));
	const loadable = (path: string) => (names.includes(basename(path)) && repo.folders.includes(dirname(path))) || places.some((side) => contextPaths(repo, side).has(path)) || dirs.some((dir) => under(path, dir));
	for (const path of await trees.dropped(loadable)) return named(path);
	for (const [slot, d] of own) if (d && onDisk(slot) && !inMerged(slot)) return named(d.key, true);
	return undefined;
}

async function resolveBases(s: Snapshot, repos: Repository[], signal: AbortSignal): Promise<Snapshot> {
	const instructions: Instructions = { status: [], folders: new Map(), context: new Map(), keys: new Map() };
	const layers = new Map(s.resolution.layers.map((l) => [l.root, l]));
	const rules = new Map<string, Map<string, Instruction>>(), texts = new Map<string, string>();
	Object.assign(instructions, { rules, texts });
	instructions.status = await Promise.all(repos.map(async (repo) => {
		const configured = s.trust.base?.get(repo.logical);
		const ref = configured ?? "origin/HEAD";
		const label = `${repo.logical}: ${ref} (${configured ? "configured" : "default"})`;
		for (const dir of repo.outer) instructions.folders.set(dir, undefined);
		try {
			const read = await readRepository(s, repo, ref, signal);
			if (typeof read === "string") return `${label}: ${read}; using disk`;
			// Published together, so a repository whose read fails keeps its disk files alone.
			for (const [path, file] of read.folders) instructions.folders.set(path, file);
			for (const [path, text] of read.context) instructions.context.set(path, text);
			for (const [path, key] of read.keys) instructions.keys.set(path, key);
			for (const [path, text] of read.texts) texts.set(path, text);
			for (const [root, layer] of read.layers) layers.set(root, layer);
			for (const [dir, files] of read.rules) rules.set(dir, files);
			return `${label} at ${read.sha.slice(0, 7)}`;
		} catch (error) {
			if (signal.aborted) throw error;
			const { stderr, message } = error as Error & { stderr?: string };
			return `${label}: Git read failed (${(stderr || message).trim().split("\n")[0]!.slice(0, 120)}); using disk`;
		}
	}));
	const ordered = innerLayers(layerCandidates(s.resolution.location.physical).flatMap((root) => layers.get(root) ?? []));
	const resolution = { ...s.resolution, layers: ordered };
	const trusted = ordered.filter((layer) => !s.untrusted.includes(layer));
	const sources = ruleSources(resolution, trusted, true);
	const missing = new Map<Layer, string[]>();
	for (const layer of trusted) {
		const paths = missingPaths(layer, instructions.context, rules);
		if (paths.length) missing.set(layer, paths);
	}
	// Every rule below lies in one of these. The folders that only the disk lists stay for stream extensions that scan them.
	const ruleDirs = distinctDirs([...sources.flatMap((source) => source.dirs), ...s.ruleDirs]);
	return { ...s, resolution, trusted, missing, instructions, ruleDirs, rules: loadRules(sources, rules) };
}

/** Publish only whole generations. A late or failed read cannot modify the disk snapshot. */
export function startBases(s: Snapshot, appTrusted: boolean, controller: AbortController, timeout: number): Promise<Snapshot> | undefined {
	const repos = repositories(s, appTrusted);
	if (!repos.length) return;
	const timer = setTimeout(() => controller.abort(), timeout);
	return resolveBases(s, repos, controller.signal).catch(() => {
		const reason = controller.signal.aborted ? "timeout" : "Git read failed";
		controller.abort();
		return { ...s, instructions: { status: [`${reason}; using disk until compaction`], folders: new Map(repos.flatMap((repo) => repo.outer.map((dir) => [dir, undefined] as const))), context: new Map(), keys: new Map() } };
	}).finally(() => clearTimeout(timer));
}

/** Preserve user/extension entries and insert new native files before the next descendant. */
export function replaceContext(files: ContextFile[], instructions: Instructions, insert: boolean): void {
	for (const [dir, replacement] of instructions.folders) {
		const at = files.findIndex((file) => names.includes(basename(file.path)) && physical(dirname(file.path)) === dir);
		if (at >= 0) files.splice(at, 1, ...(replacement ? [{ ...replacement }] : []));
		else if (replacement && insert) {
			const next = files.findIndex((file) => under(physical(dirname(file.path)), dir));
			files.splice(next < 0 ? files.length : next, 0, { ...replacement });
		}
	}
}

import { basename, dirname, join } from "node:path";
import { openTree, type BaseTree, type Instruction } from "./base-tree.ts";
import { checkoutOf, logicalOf } from "./checkout.ts";
import { missingPaths, ruleSources, type ContextFile } from "./context.ts";
import { ancestors, physical, realDisk, under } from "./disk.ts";
import { DEFAULT_RULES, parseLayerConfig } from "./layer-config.ts";
import { innerLayers, LAYER_FILE, layerCandidates, type Layer } from "./resolver.ts";
import { loadRules } from "./rules.ts";
import type { Snapshot } from "./snapshot.ts";
import { isTrusted } from "./trust.ts";

const names = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

interface Repository {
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

/** Only instruction fields come from Git, even when a new layer has no disk config at all. */
async function instructionsFor(root: string, disk: Layer | undefined, tree: BaseTree, cwd: string): Promise<Layer | string | undefined> {
	const file = await tree.read(join(root, LAYER_FILE));
	if (!file && !disk) return;
	const logicalRoot = disk?.logicalRoot ?? logicalOf(root, realDisk);
	const parsed = parseLayerConfig(file?.text ?? '{"rules":[],"context":[]}', logicalRoot);
	if ("error" in parsed) return `${join(root, LAYER_FILE)}: ${parsed.error}`;
	const { rules, context, declared } = parsed.config;
	const name = disk?.name ?? basename(logicalRoot);
	const resources = disk?.config ?? { name, skills: [], prompts: [], mcpServers: {}, declared: [] };
	const fields = [...resources.declared.filter((key) => key === "skills" || key === "prompts"), ...declared.filter((key) => key === "rules" || key === "context")];
	return { root, logicalRoot, name, viaLogical: !under(cwd, root), config: { ...resources, rules, context, declared: fields } };
}

const scope = (layer: Layer) => [...layer.config.context, ...layer.config.rules].map((name) => join(layer.root, name.split("/")[0]!));

interface RepositoryRead extends Omit<Instructions, "status"> {
	sha: string;
	layers: Map<string, Layer>;
	rules: Map<string, Map<string, Instruction>>;
}

/** What one repository's base gives, or why it gives nothing. */
async function readRepository(s: Snapshot, repo: Repository, ref: string, signal: AbortSignal): Promise<RepositoryRead | string> {
	const tree = await openTree(repo.root, ref, signal);
	if (typeof tree === "string") return tree;
	const disk = new Map(s.resolution.layers.map((l) => [l.root, l]));
	const out: RepositoryRead = { sha: tree.sha, folders: new Map(), context: new Map(), keys: new Map(), layers: new Map(), rules: new Map() };
	function content(path: string, file: Instruction) {
		out.keys.set(path, file.key);
		return (file.version ?? "") + file.text;
	}
	try {
		const dirs = new Set(repo.app ? DEFAULT_RULES.map((dir) => join(repo.root, dir)) : []);
		await tree.include([
			...repo.folders.flatMap((dir) => names.map((name) => join(dir, name))),
			...repo.candidates.map((root) => join(root, ".pi")),
			...s.trusted.filter((layer) => repo.candidates.includes(layer.root)).flatMap(scope),
			...(repo.app ? [join(repo.root, ".agents")] : []),
		]);
		for (const root of repo.candidates) {
			const layer = await instructionsFor(root, disk.get(root), tree, s.resolution.location.physical);
			if (typeof layer === "string") return layer;
			if (layer) out.layers.set(root, layer);
		}
		await tree.include([...out.layers.values()].flatMap(scope));
		// What this read loads, by its own names and by the files its links lead to.
		const loaded = new Set<string>();
		for (const dir of repo.folders) {
			const paths = names.map((name) => join(dir, name));
			let onDisk = realDisk.kind(paths[0]!) === "file";
			for (const path of paths) onDisk ||= await tree.changed(path);
			out.folders.set(dir, undefined);
			const pick = paths.find((path) => realDisk.kind(path) === "file");
			for (const path of paths) {
				loaded.add(path);
				// pi loads one file of a folder, so nothing is lost with the others.
				if (onDisk || !pick || physical(path) !== physical(pick)) loaded.add(physical(path));
			}
			for (const path of paths) {
				const text = onDisk ? realDisk.read(path) : undefined;
				const file = onDisk ? undefined : await tree.read(path);
				if (text === undefined && !file) continue;
				out.folders.set(dir, { path, content: file ? content(path, file) : text! });
				break;
			}
		}
		for (const { root, config } of out.layers.values()) {
			for (const name of config.context) {
				const path = join(root, name), dir = dirname(path);
				if (!config.declared.includes("context") && repo.folders.includes(dir)) {
					// The default AGENTS.md must not undo pi's choice of an override or sibling.
					const selected = out.folders.get(dir);
					out.context.set(path, selected?.path === path ? selected.content : undefined);
					continue;
				}
				const file = await tree.read(path);
				out.context.set(path, file && content(path, file));
			}
			for (const name of config.rules) dirs.add(join(root, name));
		}
		for (const dir of dirs) out.rules.set(dir, await tree.markdown(dir));
		// The branch's own file and the base's successor of it must not load together, and neither may be lost.
		const local = repo.candidates.flatMap((root) => disk.get(root) ?? []);
		const layers = [...local, ...out.layers.values()];
		for (const root of repo.candidates) loaded.add(join(root, LAYER_FILE));
		for (const path of out.context.keys()) loaded.add(path);
		for (const key of out.keys.values()) loaded.add(physical(key));
		for (const files of out.rules.values()) for (const [path, file] of files) loaded.add(path).add(physical(file.key));
		const moved = await tree.conflict([
			...repo.folders.flatMap((dir) => names.map((name) => join(dir, name))),
			...repo.candidates.map((root) => join(root, LAYER_FILE)),
			...layers.flatMap((layer) => layer.config.context.map((name) => join(layer.root, name))),
		], [...dirs, ...local.flatMap((layer) => layer.config.rules.map((name) => join(layer.root, name)))], loaded);
		if (moved) return `this branch changed ${moved} (update the branch to read the base)`;
		return out;
	} finally {
		tree.close();
	}
}

async function resolveBases(s: Snapshot, repos: Repository[], signal: AbortSignal): Promise<Snapshot> {
	const instructions: Instructions = { status: [], folders: new Map(), context: new Map(), keys: new Map() };
	const layers = new Map(s.resolution.layers.map((l) => [l.root, l]));
	const rules = new Map<string, Map<string, Instruction>>();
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
	// ruleDirs intentionally describes the disk for older stream-rule consumers.
	return { ...s, resolution, trusted, missing, instructions, rules: loadRules(sources, rules) };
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

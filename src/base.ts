import { basename, dirname, join } from "node:path";
import { openTree, type BaseTree, type Instruction } from "./base-tree.ts";
import { checkoutOf, logicalOf, placeOf } from "./checkout.ts";
import { missingPaths, ruleSources, type ContextFile } from "./context.ts";
import { ancestors, physical, realDisk, under } from "./disk.ts";
import { DEFAULT_RULES, parseLayerConfig } from "./layer-config.ts";
import { LAYER_FILE, type Layer } from "./resolver.ts";
import { distinctDirs, loadRules } from "./rules.ts";
import type { Snapshot } from "./snapshot.ts";
import { isTrusted } from "./trust.ts";

const names = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];

interface Repository {
	root: string;
	logical: string;
	folders: string[];
	layers: Layer[];
	app: boolean;
}

export interface Instructions {
	status: string[];
	/** Only folders explicitly present here replace pi's entry. Undefined removes it. */
	folders: Map<string, ContextFile | undefined>;
	context: Map<string, string | undefined>;
}

function repositories(s: Snapshot, appTrusted: boolean): Repository[] {
	const { location, app } = s.resolution;
	if (!appTrusted || !app || s.untrusted.some((l) => l.root === app.root)) return [];
	let checkout = checkoutOf(location.physical, realDisk);
	while (checkout.kind === "submodule") checkout = checkoutOf(dirname(checkout.root), realDisk);
	if (checkout.kind !== "linked") return [];
	const repos = new Map<string, Repository>();
	function repo(root: string) {
		let item = repos.get(root);
		if (!item) {
			item = { root, logical: logicalOf(root, realDisk), app: root === app!.root, folders: [], layers: [] };
			repos.set(root, item);
		}
		return item;
	}
	for (const dir of ancestors(location.physical)) {
		if (!under(dir, checkout.root)) continue;
		const place = checkoutOf(dir, realDisk);
		if (place.kind === "none" || s.untrusted.some((l) => l.root === dir)) continue;
		if (place.root === app.root || isTrusted(s.trust, place.root, logicalOf(place.root, realDisk))) repo(place.root).folders.push(dir);
	}
	for (const layer of s.trusted) {
		const place = checkoutOf(layer.root, realDisk);
		if (place.kind !== "none" && !repos.has(place.root) && !isTrusted(s.trust, place.root, logicalOf(place.root, realDisk))) continue;
		if (place.kind !== "none") repo(place.root).layers.push(layer);
	}
	return [...repos.values()];
}

async function instructionsFor(layer: Layer, tree: BaseTree): Promise<Layer> {
	const file = await tree.read(join(layer.root, LAYER_FILE));
	const parsed = parseLayerConfig(file?.text ?? '{"rules":[],"context":[]}', layer.logicalRoot);
	if ("error" in parsed) throw new Error(`invalid base ${LAYER_FILE}`);
	const { rules, context, declared } = parsed.config;
	const fields = [...layer.config.declared.filter((key) => key === "skills" || key === "prompts"), ...declared.filter((key) => key === "rules" || key === "context")];
	return { ...layer, config: { ...layer.config, rules, context, declared: fields } };
}

async function resolveBases(s: Snapshot, repos: Repository[], signal: AbortSignal): Promise<Snapshot> {
	const instructions: Instructions = { status: [], folders: new Map(), context: new Map() };
	const layers = new Map<Layer, Layer>();
	const rules = new Map<string, Map<string, Instruction>>();
	instructions.status = await Promise.all(repos.map(async (repo) => {
		const configured = s.trust.base?.get(repo.logical);
		const ref = configured ?? "origin/HEAD";
		const label = `${repo.logical}: ${ref} (${configured ? "configured" : "default"})`;
		const main = placeOf(repo.root, realDisk).repo;
		if (main && main !== repo.root && under(repo.root, main)) instructions.folders.set(main, undefined);
		const tree = await openTree(repo.root, ref, signal);
		if (typeof tree === "string") return `${label}: ${tree}; using disk`;
		const treeSha = tree.sha.slice(0, 7);
		function content(path: string, file: Instruction) {
			return file.base && file.text !== realDisk.read(path) ? `Version of ${ref} at ${treeSha}; the copy on disk differs.\n${file.text}` : file.text;
		}
		try {
			const dirs = new Set(repo.app ? DEFAULT_RULES.map((dir) => join(repo.root, dir)) : []);
			const scope = (layer: Layer) => [...layer.config.context, ...layer.config.rules].map((name) => join(layer.root, name.split("/")[0]!));
			await tree.include([
				...repo.folders.flatMap((dir) => names.map((name) => join(dir, name))),
				...repo.layers.flatMap((layer) => [join(layer.root, ".pi"), ...scope(layer)]),
				...dirs,
			]);
			const native = new Map<string, string>();
			for (const dir of repo.folders) {
				const paths = names.map((name) => join(dir, name));
				let onDisk = realDisk.kind(paths[0]!) === "file";
				for (const path of paths) onDisk ||= await tree.changed(path);
				if (onDisk) {
					const selected = paths.find((path) => realDisk.kind(path) === "file");
					if (selected) native.set(selected, realDisk.read(selected) ?? "");
					continue;
				}
				instructions.folders.set(dir, undefined);
				for (const path of paths) {
					const file = await tree.read(path);
					if (!file) continue;
					const text = content(path, file);
					native.set(path, text);
					instructions.folders.set(dir, { path, content: text });
					break;
				}
			}
			for (const layer of repo.layers) {
				const effective = await instructionsFor(layer, tree);
				layers.set(layer, effective);
				await tree.include(scope(effective));
				for (const name of effective.config.context) {
					const path = join(layer.root, name);
					const dir = dirname(path);
					if (names.includes(basename(path)) && repo.folders.includes(dir)) {
						// The default AGENTS.md must not undo pi's choice of an override or sibling.
						instructions.context.set(path, native.get(path));
						continue;
					}
					const file = await tree.read(path);
					instructions.context.set(path, file && content(path, file));
				}
				for (const name of effective.config.rules) dirs.add(join(layer.root, name));
			}
			for (const dir of dirs) rules.set(dir, await tree.markdown(dir));
			return `${label} at ${treeSha}`;
		} finally {
			tree.close();
		}
	}));
	const replace = (l: Layer) => layers.get(l) ?? l;
	const resolution = { ...s.resolution, layers: s.resolution.layers.map(replace) };
	const trusted = s.trusted.map(replace);
	const sources = ruleSources(resolution, trusted, true);
	const missing = new Map<Layer, string[]>();
	for (const layer of trusted) {
		const paths = missingPaths(layer).filter((path) => !instructions.context.has(path) && !rules.get(path)?.size);
		if (paths.length) missing.set(layer, paths);
	}
	return { ...s, resolution, trusted, missing, instructions, rules: loadRules(sources, rules), ruleDirs: distinctDirs(sources.flatMap((source) => source.dirs)) };
}

/** Publish only whole generations. A late or failed read cannot modify the disk snapshot. */
export function startBases(s: Snapshot, appTrusted: boolean, timeout: number, warn: (message: string) => void): Promise<Snapshot> | undefined {
	const repos = repositories(s, appTrusted);
	if (!repos.length) return;
	const controller = new AbortController();
	let timer: NodeJS.Timeout;
	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("timeout")), timeout);
	});
	return Promise.race([resolveBases(s, repos, controller.signal), deadline]).catch((error: unknown) => {
		controller.abort();
		const reason = error instanceof Error && error.message === "timeout" ? "timeout" : "Git read failed";
		const message = `${reason}; using disk until compaction`;
		warn(message);
		return { ...s, instructions: { status: [message], folders: new Map(), context: new Map() } };
	}).finally(() => clearTimeout(timer));
}

/** Preserve user/extension entries and insert new native files before the next descendant. */
export function replaceContext(files: ContextFile[], instructions: Instructions): void {
	for (const [dir, replacement] of instructions.folders) {
		const at = files.findIndex((file) => names.includes(basename(file.path)) && physical(dirname(file.path)) === dir);
		if (at >= 0) files.splice(at, 1, ...(replacement ? [{ ...replacement }] : []));
		else if (replacement) {
			const next = files.findIndex((file) => under(physical(dirname(file.path)), dir));
			files.splice(next < 0 ? files.length : next, 0, { ...replacement });
		}
	}
}

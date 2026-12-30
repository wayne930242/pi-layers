import { homedir } from "node:os";
import { basename, join } from "node:path";
import { logicalOf, placeOf, standingChain, type Checkout } from "./checkout.ts";
import { ancestors, type Disk, physical, realDisk, recordingDisk, type Seen, unchanged, under } from "./disk.ts";
import { type LayerConfig, parseLayerConfig } from "./layer-config.ts";

// Which layers a working folder is in. A layer is a folder holding `.pi/layer.json`. Candidates are the folder's physical ancestors and, for a linked worktree, the ancestors of the path it stands for
// above its own repository, so a worktree that lives elsewhere still sees the umbrella it belongs to. A chain that starts inside the user's home folder stops at home. Inside the checkout's own repository the worktree's files are used, never the main checkout's.
// Pure (reads only), and cached by the stamps of every file it looked at.

export const LAYER_FILE = join(".pi", "layer.json");

export interface Layer {
	name: string;
	/** The folder the layer is read from, physical. */
	root: string;
	/** The path `root` stands for: the same folder, or for a folder inside a linked worktree the matching folder of the main checkout. Trust and rule globs also match it. */
	logicalRoot: string;
	config: LayerConfig;
	/** Reached only through the logical location: not a physical ancestor of the working folder, so pi did not load its AGENTS.md. */
	viaLogical: boolean;
}

export interface Location {
	cwd: string;
	/** The working folder with symlinks resolved. */
	physical: string;
	kind: Checkout["kind"];
	/** The checkout's own root. */
	checkoutRoot?: string;
	/** The checkout the working folder's checkout stands for (the main checkout of a linked worktree). */
	repoRoot?: string;
	/** The path the working folder stands for, when it differs from `physical`. */
	logical?: string;
}

/** The working folder's own checkout as an implicit layer for rules: its `.agents/rules` load without a layer.json. */
export interface AppLayer {
	name: string;
	root: string;
	logicalRoot: string;
}

export interface LayerWarning {
	path: string;
	message: string;
}

export interface Resolution {
	location: Location;
	/** Outermost first. */
	layers: Layer[];
	app?: AppLayer;
	warnings: LayerWarning[];
}

export interface ResolveOptions {
	disk?: Disk;
	/** The user's home folder, default `os.homedir()`. For a folder inside it, home is the last folder searched for layers, on the physical and the logical chain alike. */
	home?: string;
}

interface Cached {
	seen: Map<string, Seen>;
	result: Resolution;
}

const caches = new WeakMap<object, Map<string, Cached>>();

/** The layers `cwd` is in. A repeated call for an unchanged tree answers from the cache after stat calls only. */
export function resolveLayers(cwd: string, options: ResolveOptions = {}): Resolution {
	const base = options.disk ?? realDisk;
	const key = base.cacheKey ?? base;
	const real = physical(cwd);
	const home = physical(options.home ?? homedir());
	const entry = `${home}\0${real}`;
	let cache = caches.get(key);
	const hit = cache?.get(entry);
	if (hit && unchanged(hit.seen, base)) return hit.result;
	const { disk, seen } = recordingDisk(base);
	const result = compute(cwd, real, disk, home);
	if (!cache) caches.set(key, (cache = new Map()));
	cache.set(entry, { seen, result });
	return result;
}

/** The logical location of a physical folder: where it stands inside the checkout its own checkout belongs to. */
export function logicalPath(path: string, disk: Disk = realDisk): string {
	return logicalOf(physical(path), disk);
}

function compute(cwd: string, real: string, disk: Disk, home: string): Resolution {
	const place = placeOf(real, disk);
	const logical = logicalOf(real, disk);
	const location: Location = {
		cwd,
		physical: real,
		kind: place.checkout.kind,
		...(place.root ? { checkoutRoot: place.root, repoRoot: place.repo } : {}),
		...(logical !== real ? { logical } : {}),
	};
	const candidates = layerCandidates(real, disk, home);
	const layers: Layer[] = [];
	const warnings: LayerWarning[] = [];
	for (const dir of candidates) {
		const file = join(dir, LAYER_FILE);
		if (disk.kind(file) !== "file") continue;
		const text = disk.read(file);
		const logicalRoot = logicalOf(dir, disk);
		const parsed = text === undefined ? { error: "unreadable" } : parseLayerConfig(text, logicalRoot);
		if ("error" in parsed) {
			warnings.push({ path: file, message: `layer skipped: ${parsed.error}` });
			continue;
		}
		for (const message of parsed.warnings) warnings.push({ path: file, message });
		layers.push({ name: parsed.config.name, root: dir, logicalRoot, config: parsed.config, viaLogical: !under(real, dir) });
	}
	const app = place.root && place.repo ? { name: basename(place.repo), root: place.root, logicalRoot: logicalOf(place.root, disk) } : undefined;
	return { location, layers: innerLayers(layers), ...(app ? { app } : {}), warnings };
}

export function innerLayers(layers: Layer[]): Layer[] {
	const inner = new Map(layers.map((layer) => [layer.logicalRoot, layer]));
	return layers.filter((layer) => inner.get(layer.logicalRoot) === layer);
}

/** Candidate folders include layers whose config may exist only on the fetched base. */
export function layerCandidates(real: string, disk: Disk = realDisk, home = physical(homedir())): string[] {
	return ordered(ancestors(real, home), standingChain(real, disk, home));
}

/**
 * One outer-to-inner order for the physical chain and the chain of folders the working folder stands in: the folders both start with, then the physical folders only (where a worktree lives),
 * then the rest of the standing chain (the umbrella it belongs to, down to the checkout itself and the working folder).
 */
function ordered(physicalChain: string[], standing: string[]): string[] {
	const inStanding = new Set(standing);
	let lead = 0;
	while (lead < standing.length && standing[lead] === physicalChain[lead]) lead++;
	return [...standing.slice(0, lead), ...physicalChain.filter((dir) => !inStanding.has(dir)), ...standing.slice(lead)];
}

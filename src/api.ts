import { type Disk, realDisk } from "./disk.ts";
import { resolveLayers } from "./resolver.ts";
import { defaultTrustFile, isTrusted, readTrust } from "./trust.ts";

// The stable helpers other extensions import. They compute on demand from the disk, so they work whatever order extensions load in and whether or not the pi-layers extension is running.

export { logicalPath, resolveLayers, LAYER_FILE } from "./resolver.ts";
export type { AppLayer, Layer, LayerWarning, Location, Resolution, ResolveOptions } from "./resolver.ts";
export type { LayerConfig } from "./layer-config.ts";
export { defaultTrustFile, isTrusted, readTrust } from "./trust.ts";
export type { TrustList } from "./trust.ts";

export interface InLayerOptions {
	/** The trust file to consult; defaults to `<agent dir>/pi-layers.json`. */
	trustFile?: string;
	disk?: Disk;
}

/** Whether `cwd` (default: the process's) is inside a trusted layer named `name`. An untrusted layer contributes nothing, so it does not count. */
export function inLayer(name: string, cwd: string = process.cwd(), options: InLayerOptions = {}): boolean {
	const disk = options.disk ?? realDisk;
	const trust = readTrust(options.trustFile ?? defaultTrustFile(), disk);
	return resolveLayers(cwd, { disk }).layers.some((layer) => layer.name === name && isTrusted(trust, layer.root, layer.logicalRoot));
}

import { isAbsolute, join } from "node:path";
import { type Disk, expandHome, physical, realDisk, under } from "./disk.ts";

// Which layer roots the user trusts: `<agent dir>/pi-layers.json` `{"trusted": ["/abs/path", ...]}`. A layer can start MCP processes and add prompt text, so nothing of an untrusted one loads.
// A root is trusted when it, or the path it stands for (a linked worktree's main checkout), is at or below a trusted path.

export const TRUST_FILE_NAME = "pi-layers.json";

export interface TrustList {
	file: string;
	trusted: string[];
	base?: Map<string, string>;
	/** Why the file was refused; a refused file trusts nothing. */
	error?: string;
}

const cache = new Map<string, { stamp: string | undefined; list: TrustList }>();

/** pi's agent folder, as pi finds it: PI_CODING_AGENT_DIR, else `~/.pi/agent`. */
export function agentDir(): string {
	const env = process.env.PI_CODING_AGENT_DIR;
	return env ? expandHome(env) : join(expandHome("~"), ".pi", "agent");
}

export const defaultTrustFile = (): string => join(agentDir(), TRUST_FILE_NAME);

/** The trust list in `file`, read again only when the file changed. A missing file trusts nothing, silently. */
export function readTrust(file: string = defaultTrustFile(), disk: Disk = realDisk): TrustList {
	const stamp = disk.stamp(file);
	const hit = cache.get(file);
	if (hit && hit.stamp === stamp) return hit.list;
	const list = parse(file, stamp === undefined ? undefined : disk.read(file));
	cache.set(file, { stamp, list });
	return list;
}

function parse(file: string, text: string | undefined): TrustList {
	if (text === undefined) return { file, trusted: [] };
	try {
		const raw: unknown = JSON.parse(text);
		const trusted = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).trusted : undefined;
		if (!Array.isArray(trusted) || trusted.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error('"trusted" has to be a list of absolute paths');
		const paths = trusted.map((entry: string) => expandHome(entry.trim()));
		const relative = paths.find((entry) => !isAbsolute(entry));
		if (relative) throw new Error(`"${relative}" is not an absolute path`);
		const base = new Map<string, string>();
		const refs = (raw as Record<string, unknown>).base;
		if (refs !== undefined) {
			if (!refs || typeof refs !== "object" || Array.isArray(refs)) throw new Error('"base" has to map absolute paths to refs');
			for (const [key, ref] of Object.entries(refs)) {
				const root = expandHome(key.trim());
				if (!isAbsolute(root) || typeof ref !== "string" || !ref.trim()) throw new Error('"base" has to map absolute paths to refs');
				base.set(physical(root), ref.trim());
			}
		}
		return { file, trusted: paths.map((entry) => physical(entry)), base };
	} catch (error) {
		return { file, trusted: [], error: error instanceof Error ? error.message : String(error) };
	}
}

/** Whether a layer at `root` (standing for `logicalRoot`) is trusted. */
export function isTrusted(list: TrustList, root: string, logicalRoot: string = root): boolean {
	return list.trusted.some((entry) => under(root, entry) || under(logicalRoot, entry));
}

/** The line that tells the user how to trust a layer. */
export const trustHint = (list: TrustList, root: string): string => `add ${JSON.stringify(root)} to "trusted" in ${list.file}, then /reload`;

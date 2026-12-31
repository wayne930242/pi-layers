import { basename, dirname, join } from "node:path";
import { runGit } from "./base-tree.ts";
import { names } from "./base.ts";
import { checkoutOf, logicalOf } from "./checkout.ts";
import { ancestors, physical, realDisk, under } from "./disk.ts";
import { DEFAULT_RULES, parseLayerConfig } from "./layer-config.ts";
import { LAYER_FILE } from "./resolver.ts";
import { isTrusted, readTrust, type TrustList } from "./trust.ts";

// Which files only `layers_edit` changes. The paths are judged first, so an ordinary edit starts no process.

export interface GuardOptions {
	trustFile: string;
	/** The checkout of the session, when pi trusts the project. */
	app?: string;
	/** The context files this session has loaded. */
	loaded: readonly string[];
}

function ofUser(trust: TrustList, dir: string, path: string): boolean {
	const own = names.map((name) => join(dir, name)), main = own.find((file) => realDisk.kind(file) === "file") ?? join(dir, "AGENTS.md");
	return physical(main) === path || [...trust.sources ?? []].some(([file, sources]) => file === path || sources.includes(path));
}

/** Whether a repository's instructions name this path: the root's context file, a rule folder, a listed context file, or a nested one the session loaded. */
function ofRepository(trust: TrustList, root: string, path: string, loaded: readonly string[]): boolean {
	const dir = dirname(path), at = names.indexOf(basename(path));
	if (at >= 0) {
		// A name pi would pick before the present one takes its place.
		const picked = names.findIndex((name) => realDisk.kind(join(dir, name)) === "file");
		if (dir === root && (picked < 0 || at <= picked)) return true;
	}
	if (loaded.some((file) => physical(file) === path)) return true;
	const markdown = path.endsWith(".md");
	if (markdown && DEFAULT_RULES.some((name) => under(path, physical(join(root, name))))) return true;
	for (const layer of ancestors(dir).filter((one) => under(one, root))) {
		const text = realDisk.read(join(layer, LAYER_FILE));
		if (text === undefined || !isTrusted(trust, layer, logicalOf(layer, realDisk))) continue;
		const parsed = parseLayerConfig(text, layer);
		if (!("config" in parsed)) continue;
		if (parsed.config.context.some((name) => physical(join(layer, name)) === path) || (markdown && parsed.config.rules.some((name) => under(path, physical(join(layer, name)))))) return true;
	}
	return false;
}

/** Whether `edit` and `write` have to leave this file to the tool. */
export async function governed(target: string, { trustFile, app, loaded }: GuardOptions, signal: AbortSignal): Promise<boolean> {
	const path = physical(target), trust = readTrust(trustFile);
	const user = ofUser(trust, physical(dirname(trustFile)), path);
	const place = checkoutOf(dirname(path), realDisk);
	if (place.kind === "none") return user;
	const { root } = place, logical = logicalOf(root, realDisk);
	if (!user && !ofRepository(trust, root, path, loaded)) return false;
	if (root !== app && !isTrusted(trust, root, logical)) return user;
	try {
		if (!user) {
			const ref = trust.base?.get(logical) ?? "origin/HEAD";
			if ((await runGit(root, signal, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { answers: [1] })).code) return false;
		}
		// Whoever resolves a merge has to write the file.
		return !(await runGit(root, signal, ["ls-files", "-u", "-z", "--", path])).out;
	} catch {
		return user;
	}
}

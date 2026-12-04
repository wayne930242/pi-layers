import { join } from "node:path";
import type { Disk } from "./disk.ts";

// `core.worktree` from a repository's own config file, parsed in-process (no `git` spawn) and cached by the file's mtime and size. Only local settings count: includes are never followed.
// Ported from pi-straw-boss `src/procs/gitconfig.ts`.

interface Config {
	worktree?: string;
}

const escapes = new Map([["n", "\n"], ["t", "\t"], ["b", "\b"], ['"', '"'], ["\\", "\\"]]);
const configs = new WeakMap<object, Map<string, { stamp: string; config: Config }>>();

function parse(text: string): Config {
	const config: Config = {};
	let section = "";
	let sub: string | undefined;
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		let line = (lines[i] ?? "").trimStart();
		if (!line || /^[;#]/.test(line)) continue;
		if (line.startsWith("[")) {
			const header = /^\[([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]\s*/.exec(line);
			if (!header) return {};
			section = (header[1] ?? "").toLowerCase();
			sub = header[2];
			line = line.slice(header[0].length);
			if (!line || /^[;#]/.test(line)) continue;
		}
		const field = /^([a-z][\w-]*)\s*(?:=\s*(.*)|([;#].*)?)$/i.exec(line);
		if (!field || !section) return {};
		let raw = field[2] ?? "";
		let value = "";
		let space = "";
		let quoted = false;
		for (let pos = 0; pos < raw.length; pos++) {
			let ch = raw[pos] ?? "";
			if (!quoted && (ch === "#" || ch === ";")) break;
			if (ch === "\\") {
				if (++pos === raw.length) {
					raw = lines[++i] ?? "";
					pos = -1;
					continue;
				}
				const escape = escapes.get(raw[pos] ?? "");
				if (escape === undefined) return {};
				ch = escape;
			} else if (ch === '"') {
				quoted = !quoted;
				continue;
			} else if (!quoted && /[ \t]/.test(ch)) {
				space += ch;
				continue;
			}
			value += space + ch;
			space = "";
		}
		if (quoted) return {};
		if (section === "core" && sub === undefined && (field[1] ?? "").toLowerCase() === "worktree") config.worktree = value;
	}
	return config;
}

/** The local config of the git directory `common`. */
export function localConfig(common: string, disk: Disk): Config {
	const file = join(common, "config");
	const stamp = disk.stamp(file);
	const key = disk.cacheKey ?? disk;
	let cache = configs.get(key);
	const hit = cache?.get(common);
	if (hit && hit.stamp === stamp) return hit.config;
	const config = parse(disk.read(file) ?? "");
	if (stamp !== undefined) {
		if (!cache) configs.set(key, (cache = new Map()));
		cache.set(common, { stamp, config });
	} else cache?.delete(common);
	return config;
}

import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import nodePath, { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

// The few facts resolution needs from the disk, injected so a test can count them. `stamp` (mtime and size) lets a cached answer be checked with stat calls only.

/** A path flavour: `node:path` itself, or its `posix` or `win32` variant. */
export type PathFlavour = typeof nodePath;

export interface Disk {
	kind(path: string): "file" | "dir" | undefined;
	read(path: string): string | undefined;
	stamp(path: string): string | undefined;
	/** What caches keyed by disk use, so a wrapper shares its base disk's caches. */
	cacheKey?: object;
}

export const realDisk: Disk = {
	// Only a regular file is a file: a FIFO, socket or device where a file is expected would block a synchronous read.
	kind: (path) => {
		try {
			const s = statSync(path);
			return s.isDirectory() ? "dir" : s.isFile() ? "file" : undefined;
		} catch {
			return undefined;
		}
	},
	read: (path) => {
		try {
			return statSync(path).isFile() ? readFileSync(path, "utf8") : undefined;
		} catch {
			return undefined;
		}
	},
	stamp: (path) => {
		try {
			const s = statSync(path, { bigint: true });
			return `${s.mtimeNs}:${s.size}`;
		} catch {
			return undefined;
		}
	},
};

/** What a cached answer depends on for one path: its kind (existence and type) or, for a file that was read, its stamp. */
export interface Seen {
	how: "kind" | "stamp";
	value: string | undefined;
}

/** A Disk that remembers what it was asked about each path, so a cached result can be checked with stat calls only. */
export function recordingDisk(disk: Disk): { disk: Disk; seen: Map<string, Seen> } {
	const seen = new Map<string, Seen>();
	const stamp = (path: string) => {
		const known = seen.get(path);
		if (known?.how === "stamp") return known.value;
		const value = disk.stamp(path);
		seen.set(path, { how: "stamp", value });
		return value;
	};
	return {
		seen,
		disk: {
			kind: (path) => {
				const kind = disk.kind(path);
				if (!seen.has(path)) seen.set(path, { how: "kind", value: kind });
				return kind;
			},
			read: (path) => (stamp(path), disk.read(path)),
			stamp,
			cacheKey: disk.cacheKey ?? disk,
		},
	};
}

/** Whether every path still looks as it did when `seen` was recorded. */
export const unchanged = (seen: Map<string, Seen>, disk: Disk): boolean => [...seen].every(([path, { how, value }]) => (how === "kind" ? disk.kind(path) : disk.stamp(path)) === value);

/**
 * The physical path: symlinks resolved and the case the disk has (`/tmp` is `/private/tmp` on macOS). A path that is not there is resolved from its nearest folder that is.
 * Ported from pi-straw-boss `src/procs/worktree.ts`.
 */
export function physical(path: string): string {
	const abs = resolve(path);
	const tail: string[] = [];
	for (let dir = abs; ; dir = dirname(dir)) {
		try {
			return join(realpathSync.native(dir), ...tail.reverse());
		} catch {
			if (dirname(dir) === dir) return abs;
			tail.push(basename(dir));
		}
	}
}

/** Whether `path` is `root` or below it (a sibling sharing a prefix is not). */
export function under(path: string, root: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** A path as the platform compares it: on Windows letter case (drive letter included) and `\` versus `/` do not matter; elsewhere the text is exact. Trailing separators are dropped. */
function comparable(path: string, p: PathFlavour): string {
	let out = p.normalize(path);
	const root = p.parse(out).root;
	while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1);
	return p.sep === "\\" ? out.toLowerCase() : out;
}

/** Whether two paths name the same folder, compared as the platform compares paths. */
export const samePath = (a: string, b: string, p: PathFlavour = nodePath): boolean => comparable(a, p) === comparable(b, p);

/**
 * `path` and every folder above it, outermost first. When `home` is given and `path` is at or below it, the walk stops at `home`: nothing above the user's home folder is looked at. A path outside
 * `home` (another drive, `/srv`, `/tmp`) walks up to its drive or filesystem root. `p` is the path flavour, so Windows paths can be checked anywhere.
 */
export function ancestors(path: string, home?: string, p: PathFlavour = nodePath): string[] {
	const out: string[] = [];
	for (let dir = path; ; dir = p.dirname(dir)) {
		out.push(dir);
		if (p.dirname(dir) === dir) break;
	}
	if (home !== undefined) {
		const stop = comparable(home, p);
		const at = out.findIndex((dir) => comparable(dir, p) === stop);
		if (at >= 0) out.length = at + 1;
	}
	return out.reverse();
}

export const expandHome = (path: string): string => (path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

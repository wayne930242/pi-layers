import { sep } from "node:path";

// Rule `paths:` globs. `*` and `?` stay in one segment, `**` crosses folders, `{a,b}` expands, `[abc]` is a class (`!` or `^` negates, `\[` is a literal bracket), a trailing `/` means the folder's
// contents, and a leading `./` or `/` is dropped. An unreadable pattern matches nothing.
// Ported from pi-code `extensions/internal/path-rules.ts` (MIT, ilovepixelart, v1.10.2).

const BRACE_LIMIT = 1000;
const PATTERN_LIMIT = 1000;
const NEVER = "(?!)";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

interface BraceGroup {
	start: number;
	end: number;
	options: string[];
}

function braceGroupAt(pattern: string, open: number): BraceGroup | undefined {
	let depth = 1;
	let optionStart = open + 1;
	const options: string[] = [];
	for (let i = open + 1; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "{") depth++;
		else if (ch === "," && depth === 1) {
			options.push(pattern.slice(optionStart, i));
			optionStart = i + 1;
		} else if (ch === "}" && --depth === 0) {
			if (options.length === 0) return undefined;
			options.push(pattern.slice(optionStart, i));
			return { start: open, end: i, options };
		}
	}
	return undefined;
}

function firstBraceGroup(pattern: string): BraceGroup | undefined {
	for (let open = pattern.indexOf("{"); open !== -1; open = pattern.indexOf("{", open + 1)) {
		const group = braceGroupAt(pattern, open);
		if (group) return group;
	}
	return undefined;
}

function expandBraces(pattern: string): string[] | undefined {
	const group = firstBraceGroup(pattern);
	if (!group) return [pattern];
	const out: string[] = [];
	for (const option of group.options) {
		const branch = expandBraces(pattern.slice(0, group.start) + option + pattern.slice(group.end + 1));
		if (!branch) return undefined;
		out.push(...branch);
		if (out.length > BRACE_LIMIT) return undefined;
	}
	return out;
}

function bracketEnd(pattern: string, start: number): number {
	let i = start + 1;
	if (pattern[i] === "!" || pattern[i] === "^") i++;
	if (pattern[i] === "]") i++;
	for (; i < pattern.length; i++) if (pattern[i] === "]") return i;
	return -1;
}

function bracketClass(body: string): string | undefined {
	const negated = body.startsWith("!") || body.startsWith("^");
	const members = (negated ? body.slice(1) : body).replace(/[\\\]^]/g, (ch) => `\\${ch}`);
	const source = `[${negated ? "^" : ""}${members}]`;
	try {
		new RegExp(source);
		return source;
	} catch {
		return undefined;
	}
}

function step(pattern: string, i: number): { source: string; next: number } | undefined {
	const ch = pattern[i] ?? "";
	if (ch === "\\" && (pattern[i + 1] === "[" || pattern[i + 1] === "]")) return { source: escapeRegExp(pattern[i + 1] ?? ""), next: i + 2 };
	if (ch === "[") {
		const end = bracketEnd(pattern, i);
		const cls = end === -1 ? undefined : bracketClass(pattern.slice(i + 1, end));
		return cls === undefined ? undefined : { source: cls, next: end + 1 };
	}
	if (ch === "*") {
		if (pattern[i + 1] !== "*") return { source: "[^/]*", next: i + 1 };
		const atSegmentStart = i === 0 || pattern[i - 1] === "/";
		return atSegmentStart && pattern[i + 2] === "/" ? { source: "(?:[^/]+/)*", next: i + 3 } : { source: ".*", next: i + 2 };
	}
	if (ch === "?") return { source: "[^/]", next: i + 1 };
	return { source: escapeRegExp(ch), next: i + 1 };
}

function translate(pattern: string): string | undefined {
	let out = "";
	for (let i = 0; i < pattern.length; ) {
		const next = step(pattern, i);
		if (!next) return undefined;
		out += next.source;
		i = next.next;
	}
	return out;
}

function source(pattern: string): string {
	const sources = (expandBraces(pattern) ?? [pattern]).map(translate);
	if (sources.some((s) => s === undefined)) return NEVER;
	return sources.length === 1 ? (sources[0] as string) : `(?:${sources.join("|")})`;
}

/** Globs compiled once, for repeated matching. Blank entries drop out. */
export function compileGlobs(globs: readonly string[]): RegExp[] {
	const out: RegExp[] = [];
	for (const raw of globs) {
		if (out.length >= PATTERN_LIMIT) break;
		let glob = raw.trim();
		if (!glob) continue;
		if (glob.startsWith("./")) glob = glob.slice(2);
		else if (glob.startsWith("/")) glob = glob.slice(1);
		if (glob.endsWith("/")) glob += "**";
		out.push(new RegExp(`^${source(glob)}$`));
	}
	return out;
}

/** Whether a root-relative path matches one of the compiled globs. */
export const matchesGlobs = (relPath: string, globs: readonly RegExp[]): boolean => {
	const posix = relPath.split(sep).join("/");
	return globs.some((glob) => glob.test(posix));
};

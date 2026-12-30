import { readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Instruction } from "./base-tree.ts";
import { compileGlobs, matchesGlobs } from "./glob.ts";
import { parseFrontmatter, stripBlockComments } from "./markdown.ts";

// Among non-stream rules for this role, a rule without `paths:` goes into the system prompt; a rule with `paths:` (globs relative to the layer root)
// is listed as a pointer, and its body is added to the result of the first read/edit/write that touches a matching file, once per rule until compaction or /tree.
// Behaviour follows pi-code `extensions/claude-rules.ts` (MIT, ilovepixelart, v1.10.2).

export interface RuleSource {
	/** How the prompt names where the rules come from, e.g. `layer acme`. */
	label: string;
	/** The folder `paths:` globs are relative to, physical. */
	root: string;
	/** The path `root` stands for; globs match against it too, so an umbrella rule covers files in an outside worktree. */
	logicalRoot: string;
	/** Absolute rules folders. */
	dirs: string[];
}

export interface InlineRule {
	file: string;
	body: string;
	label: string;
	/** The root of the source the rule came from. */
	root: string;
}

export interface ScopedRule {
	file: string;
	base?: boolean;
	paths: string[];
	globs: RegExp[];
	body: string;
	roots: string[];
	label: string;
	root: string;
}

export interface RuleInfo {
	file: string;
	label: string;
	root: string;
	kind: "inline" | "path" | "TTSR";
	agents?: string[] | null;
}

export interface RuleSet {
	files: { path: string; text: string }[];
	/** Inventory for /layers, including stream rules and rules for other roles. */
	all: RuleInfo[];
	inline: InlineRule[];
	scoped: ScopedRule[];
}

/** The role `agents` is matched against: `main` for a session that is no child, undefined for a child without a role. */
export function sessionRole(): string | undefined {
	if (!process.env.PI_SUBAGENT_ID) return "main";
	const role = process.env.PI_SUBAGENT_AGENT?.trim();
	return role && role !== "main" ? role : undefined;
}

const realOr = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

/** Every `.md` below `dir`, sorted, following symlinked folders once. */
export function markdownFiles(dir: string, visited = new Set<string>()): string[] {
	const real = realOr(dir);
	if (visited.has(real)) return [];
	visited.add(real);
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
	const out: string[] = [];
	for (const entry of entries) {
		const full = join(dir, entry.name);
		let isDir = entry.isDirectory();
		let isFile = entry.isFile();
		if (entry.isSymbolicLink()) {
			try {
				const stat = statSync(full);
				isDir = stat.isDirectory();
				isFile = stat.isFile();
			} catch {
				continue;
			}
		}
		if (isDir) out.push(...markdownFiles(full, visited));
		else if (isFile && entry.name.endsWith(".md")) out.push(full);
	}
	return out;
}

/** The folders without repeats, compared by real path; the first spelling stays. */
export function distinctDirs(dirs: readonly string[]): string[] {
	const seen = new Set<string>();
	return dirs.filter((dir) => !seen.has(realOr(dir)) && seen.add(realOr(dir)));
}

/** The rules of every source, outer source first. A file reached twice (the umbrella as a layer and as the checkout) counts once, at its first place. */
export function loadRules(sources: readonly RuleSource[], effective?: Map<string, Map<string, Instruction>>): RuleSet {
	const role = sessionRole();
	const set: RuleSet = { files: [], all: [], inline: [], scoped: [] };
	const seen = new Set<string>();
	for (const source of sources) {
		for (const dir of source.dirs) {
			const resolved = effective?.get(dir);
			for (const file of resolved?.keys() ?? markdownFiles(dir)) {
				const instruction = resolved?.get(file);
				const real = instruction?.key ?? realOr(file);
				if (seen.has(real)) continue;
				seen.add(real);
				let text: string;
				try {
					text = instruction?.text ?? readFileSync(file, "utf8");
				} catch {
					continue;
				}
				set.files.push({ path: file, text });
				const parsed = parseFrontmatter(text);
				const body = stripBlockComments(parsed.body).trim();
				if (!body && !parsed.stream) continue;
				const origin = { file, label: source.label, root: source.root };
				const { agents, paths, stream } = parsed;
				set.all.push({ ...origin, agents, kind: stream ? "TTSR" : paths.length ? "path" : "inline" });
				if (stream || (agents && (!role || !agents.includes(role)))) continue;
				if (!paths.length) set.inline.push({ ...origin, body: (instruction?.version ?? "") + body });
				else set.scoped.push({ ...origin, base: instruction?.base, paths, globs: compileGlobs(paths), body, roots: [...new Set([source.root, source.logicalRoot])] });
			}
		}
	}
	return set;
}

/** The pointer list for scoped rules, grouped by where they come from. Empty when there are none. */
export function rulePointers(scoped: readonly ScopedRule[]): string {
	if (scoped.length === 0) return "";
	const groups = new Map<string, ScopedRule[]>();
	for (const rule of scoped) groups.set(rule.label, [...(groups.get(rule.label) ?? []), rule]);
	const pointer = (rule: ScopedRule) => `- ${rule.base ? "Rule text arrives with the first matching file" : rule.file} — applies when working on: ${rule.paths.join(", ")}`;
	const lists = [...groups].map(([label, rules]) => `Path-scoped rules from ${label}:\n\n${rules.map(pointer).join("\n")}`);
	if (scoped.some((rule) => !rule.base)) lists.push("Read the relevant rule file with the read tool before working on the files it covers.");
	return lists.join("\n\n");
}

const inside = (rel: string): boolean => rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);

/** Splits pending rules into those a touched file matches and those still waiting. `targets` are the file's absolute paths (physical and logical). */
export function matchRules(pending: readonly ScopedRule[], targets: readonly string[]): { matched: ScopedRule[]; remaining: ScopedRule[] } {
	const matched: ScopedRule[] = [];
	const remaining: ScopedRule[] = [];
	for (const rule of pending) {
		const hit = rule.roots.some((root) => targets.some((target) => {
			const rel = relative(root, target);
			return inside(rel) && matchesGlobs(rel, rule.globs);
		}));
		(hit ? matched : remaining).push(rule);
	}
	return { matched, remaining };
}

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ContextFile } from "./context.ts";
import { ancestors, expandHome } from "./disk.ts";
import { distinctDirs, markdownFiles, type RuleInfo, type ScopedRule } from "./rules.ts";
import { agentDir } from "./trust.ts";

// The `/loads` report: what this session has loaded, by name and size. Reads only; file contents never appear.

export interface LoadsInput {
	cwd: string;
	/** The role rules are matched against; undefined for a child without one. */
	role: string | undefined;
	/** Context files pi loaded itself. */
	native: readonly ContextFile[];
	/** Context files trusted layers add. */
	added: readonly ContextFile[];
	skills: ReadonlyArray<{ name: string; description: string; filePath: string; disableModelInvocation?: boolean }>;
	tools: readonly string[];
	rules: readonly RuleInfo[];
	/** Rule files that extensions other than pi-layers read; whether they applied them is not known here. */
	others: readonly string[];
	/** Path rules whose text has not been shown since the last start, compaction or /tree. */
	pending: readonly ScopedRule[];
}

/** As claude-rules looks: the nearest existing `.claude/rules` from `cwd` up to its git root; outside a repository, `cwd` alone. */
function nearestClaudeRules(cwd: string): string[] {
	const up = ancestors(cwd).reverse(), root = up.findIndex((dir) => existsSync(join(dir, ".git")));
	const found = up.slice(0, root < 0 ? 1 : root + 1).map((dir) => join(dir, ".claude", "rules")).find((dir) => existsSync(dir));
	return found ? [found] : [];
}

/** The rule folders other extensions read: `.claude/rules` and the user's (claude-rules), `.pi/rules` and the agent folder's (stream rules). */
export function otherRuleFiles(cwd: string): string[] {
	const config = process.env.CLAUDE_CONFIG_DIR ? resolve(expandHome(process.env.CLAUDE_CONFIG_DIR)) : join(homedir(), ".claude");
	return distinctDirs([...nearestClaudeRules(cwd), join(cwd, ".pi", "rules"), join(config, "rules"), join(agentDir(), "rules")]).flatMap((dir) => markdownFiles(dir));
}

const size = (count: number): string => `${count.toLocaleString("en-US")} chars`;

export function describeLoads(input: LoadsInput, filter = ""): string {
	const wanted = filter.trim().toLowerCase();
	const lines = [`Loaded in ${input.cwd} (role: ${input.role ?? "child without a role"})`];
	const section = (title: string, rows: string[], count = rows.length) => {
		const shown = wanted ? rows.filter((row) => row.toLowerCase().includes(wanted)) : rows;
		if (wanted && shown.length === 0) return;
		lines.push("", `${title} (${wanted ? `${shown.length} of ${count}` : count})`, ...shown.map((row) => `  ${row}`));
	};
	const files = [...input.native.map((file) => ({ file, from: "" })), ...input.added.map((file) => ({ file, from: ", from a layer" }))];
	section("Context files", files.map(({ file, from }) => `${file.path} (${size(file.content.length)}${from})`));

	const mine = (rule: RuleInfo) => !rule.agents || (input.role !== undefined && rule.agents.includes(input.role));
	const waiting = new Set(input.pending.map((rule) => rule.file));
	const state = (rule: RuleInfo) => (rule.kind === "inline" ? "in the prompt" : rule.kind === "TTSR" ? "stream rule, for a TTSR extension" : waiting.has(rule.file) ? "waits for a matching file" : "shown");
	section("Rules from pi-layers", input.rules.filter(mine).map((rule) => `${rule.file} (${state(rule)}${rule.agents === null ? "; its agents field is malformed, so it applies to everyone" : ""})`));
	section("Rules for other roles, not loaded", input.rules.filter((rule) => !mine(rule)).map((rule) => `${rule.file} (${rule.agents?.join(", ")})`));

	section("Rule files of other extensions (whether they applied is not known here)", [...input.others]);

	const skills = [...input.skills].sort((a, b) => a.name.localeCompare(b.name));
	section("Skills", skills.map((skill) => `${skill.name}${skill.disableModelInvocation ? " (only by command)" : ""}: ${skill.filePath}`));
	section("Tools", wanted ? [...input.tools] : input.tools.length ? [input.tools.join(", ")] : [], input.tools.length);
	if (wanted && lines.length === 1) lines.push("", `Nothing listed here matches "${filter.trim()}".`);
	const described = input.skills.filter((skill) => !skill.disableModelInvocation).reduce((sum, skill) => sum + skill.description.length, 0);
	if (!wanted) lines.push("", `Skill descriptions: ${size(described)}. /loads <word> filters; /layers shows trust and missing paths.`);
	return lines.join("\n");
}

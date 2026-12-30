import type { ContextFile } from "./context.ts";
import type { RuleInfo, ScopedRule } from "./rules.ts";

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
	/** Path rules whose text has not been shown since the last start, compaction or /tree. */
	pending: readonly ScopedRule[];
}

const size = (count: number): string => `${count.toLocaleString("en-US")} chars`;

export function describeLoads(input: LoadsInput, filter = ""): string {
	const wanted = filter.trim().toLowerCase();
	const lines = [`Loaded in ${input.cwd} (role: ${input.role ?? "child without a role"})`];
	const section = (title: string, rows: string[]) => {
		const shown = wanted ? rows.filter((row) => row.toLowerCase().includes(wanted)) : rows;
		if (wanted && shown.length === 0) return;
		lines.push("", `${title} (${wanted ? `${shown.length} of ${rows.length}` : rows.length})`, ...shown.map((row) => `  ${row}`));
	};
	const files = [...input.native.map((file) => ({ file, from: "" })), ...input.added.map((file) => ({ file, from: ", from a layer" }))];
	section("Context files", files.map(({ file, from }) => `${file.path} (${size(file.content.length)}${from})`));

	const mine = (rule: RuleInfo) => !rule.agents || (input.role !== undefined && rule.agents.includes(input.role));
	const waiting = new Set(input.pending.map((rule) => rule.file));
	const state = (rule: RuleInfo) => (rule.kind === "inline" ? "in the prompt" : rule.kind === "TTSR" ? "stream rule, see /ttsr" : waiting.has(rule.file) ? "waits for a matching file" : "shown");
	section("Rules", input.rules.filter(mine).map((rule) => `${rule.file} (${state(rule)})`));
	section("Rules for other roles, not loaded", input.rules.filter((rule) => !mine(rule)).map((rule) => `${rule.file} (${rule.agents?.join(", ")})`));

	const skills = [...input.skills].sort((a, b) => a.name.localeCompare(b.name));
	section("Skills", skills.map((skill) => `${skill.name}${skill.disableModelInvocation ? " (only by command)" : ""}: ${skill.filePath}`));
	section("Tools", wanted ? [...input.tools] : input.tools.length ? [input.tools.join(", ")] : []);
	if (wanted && lines.length === 1) lines.push("", `Nothing loaded matches "${filter.trim()}".`);
	const described = input.skills.filter((skill) => !skill.disableModelInvocation).reduce((sum, skill) => sum + skill.description.length, 0);
	if (!wanted) lines.push("", `Skill descriptions: ${size(described)}. /loads <word> filters; /layers shows trust and missing paths.`);
	return lines.join("\n");
}

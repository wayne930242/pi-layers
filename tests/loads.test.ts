import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { otherRuleFiles } from "../src/loads.ts";
import { harness } from "./harness.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-loads-")));
after(() => rmSync(root, { recursive: true, force: true }));
const app = join(root, "app");
const rules = join(root, "rules");
for (const dir of [join(root, ".pi"), rules, join(app, ".git")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(root, "TEAM.md"), "Team words that stay private.");
writeFileSync(join(root, ".pi", "layer.json"), JSON.stringify({ rules: ["rules"], context: ["TEAM.md"] }));
writeFileSync(join(root, "trusted.json"), JSON.stringify({ trusted: [root] }));
const rule = (name: string, fields: string) => writeFileSync(join(rules, `${name}.md`), `---\n${fields}\n---\nBody of ${name}`);
rule("always", "description: all");
rule("typed", "paths: app/**/*.ts");
rule("stream", "condition: test");
rule("review", "agents: [reviewer]");
rule("odd", "agents: reviewer");
mkdirSync(join(app, ".claude", "rules"), { recursive: true });
writeFileSync(join(app, ".claude", "rules", "own.md"), "Body of own");

const skill = (name: string, extra = {}) => ({ name, description: "0123456789", filePath: `/skills/${name}/SKILL.md`, ...extra });
const base = { contextFiles: [{ path: "/own/AGENTS.md", content: "secret" }], skills: [skill("zeta"), skill("alpha"), skill("quiet", { disableModelInvocation: true })], selectedTools: ["read", "bash"] };

async function loads(env: Record<string, string>, steps: (h: ReturnType<typeof harness>) => Promise<void>, args = "") {
	const previous = process.env;
	process.env = { ...previous, PI_SUBAGENT_ID: undefined, PI_SUBAGENT_AGENT: undefined, CLAUDE_CONFIG_DIR: join(root, "none"), PI_CODING_AGENT_DIR: join(root, "none"), ...env };
	try {
		const h = harness(app, { trustFile: join(root, "trusted.json") });
		h.base = base;
		await h.start();
		await steps(h);
		await h.run("loads", args);
		return h.notices.at(-1)!.message;
	} finally {
		process.env = previous;
	}
}

test("/loads names what this session has, with the state of each rule and no contents", async () => {
	const text = await loads({}, async () => {});
	assert.match(text, /^Loaded in .*app \(role: main\)/);
	assert.match(text, /Context files \(2\)\n {2}\/own\/AGENTS\.md \(6 chars\)\n {2}.*TEAM\.md \(\d+ chars, from a layer\)/);
	assert.match(text, /always\.md \(in the prompt\)/);
	assert.match(text, /typed\.md \(waits for a matching file\)/);
	assert.match(text, /stream\.md \(stream rule, for a TTSR extension\)/);
	assert.match(text, /Rules for other roles, not loaded \(1\)\n {2}.*review\.md \(reviewer\)/);
	assert.match(text, /Skills \(3\)\n {2}alpha: .*\n {2}quiet \(only by command\): .*\n {2}zeta: /);
	assert.match(text, /Tools \(2\)\n {2}read, bash/);
	assert.match(text, /Rule files of other extensions .*\(1\)\n {2}.*\.claude\/rules\/own\.md/);
	assert.match(text, /odd\.md \(in the prompt; its agents field is malformed/);
	assert.match(text, /Skill descriptions: 20 chars/);
	assert.doesNotMatch(text, /secret|stay private|Body of/);
});

test("a path rule turns to shown once its text was given, and waits again after compaction", async () => {
	const touch = async (h: ReturnType<typeof harness>) => void (await h.read(join(app, "a.ts")));
	assert.match(await loads({}, touch), /typed\.md \(shown\)/);
	assert.match(await loads({}, async (h) => { await touch(h); await h.fire("session_compact"); }), /typed\.md \(waits/);
});

test("the role decides, and a word filters", async () => {
	const reviewer = await loads({ PI_SUBAGENT_ID: "x", PI_SUBAGENT_AGENT: "reviewer" }, async () => {});
	assert.match(reviewer, /role: reviewer/);
	assert.match(reviewer, /review\.md \(in the prompt\)/);
	assert.match(await loads({ PI_SUBAGENT_ID: "x" }, async () => {}), /role: child without a role/);
	const some = await loads({}, async () => {}, " ALPHA ");
	assert.match(some, /Skills \(1 of 3\)\n {2}alpha/);
	assert.doesNotMatch(some, /zeta|Context files/);
	assert.match(await loads({}, async () => {}, "nothing-here"), /Nothing listed here matches "nothing-here"/);
});

test("as claude-rules looks: the nearest .claude/rules up to the git root, even an empty one, and nothing above it", () => {
	const inner = join(app, "inner"), nested = join(app, "nested"), own = join(app, ".claude", "rules", "own.md");
	for (const dir of [join(inner, "src"), join(nested, ".git"), join(nested, "src")]) mkdirSync(dir, { recursive: true });
	assert.ok(otherRuleFiles(join(inner, "src")).includes(own));
	mkdirSync(join(inner, ".claude", "rules"), { recursive: true });
	assert.ok(!otherRuleFiles(join(inner, "src")).includes(own), "an empty nearer folder counts");
	writeFileSync(join(inner, ".claude", "rules", "near.md"), "near");
	assert.ok(otherRuleFiles(join(inner, "src")).includes(join(inner, ".claude", "rules", "near.md")));
	assert.ok(!otherRuleFiles(join(nested, "src")).includes(own), "not past a nested repository's root");
	mkdirSync(join(nested, ".pi"));
	mkdirSync(join(nested, ".claude", "rules"), { recursive: true });
	writeFileSync(join(nested, ".claude", "rules", "one.md"), "one");
	symlinkSync(join(nested, ".claude", "rules"), join(nested, ".pi", "rules"));
	assert.equal(otherRuleFiles(nested).filter((file) => file.endsWith(`${sep}one.md`)).length, 1);
});

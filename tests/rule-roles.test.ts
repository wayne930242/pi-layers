import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseFrontmatter } from "../src/markdown.ts";
import { distinctDirs } from "../src/rules.ts";
import { takeSnapshot, view, type ResolvedEvent } from "../src/snapshot.ts";
import { harness } from "./harness.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-layer-rules-")));
after(() => rmSync(root, { recursive: true, force: true }));
const app = join(root, "app");
const shared = join(root, "shared");
const local = join(app, ".agents", "rules");
const trustFile = join(root, "trusted.json");
for (const dir of [join(root, ".pi"), shared, local, join(app, ".git")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(root, ".pi", "layer.json"), JSON.stringify({ rules: ["shared", "optional"] }));
writeFileSync(trustFile, JSON.stringify({ trusted: [root] }));

function rule(dir: string, name: string, fields: string) {
	writeFileSync(join(dir, `${name}.md`), `---\n${fields}\n---\nBody: ${name}`);
}
rule(shared, "review", "agents: [reviewer, custom-role] # review only");
rule(shared, "on-touch", "agents:\n  - reviewer\npaths: app/**/*.ts");
rule(local, "primary", "agents: [main]");
rule(local, "common", "description: shared");
rule(shared, "stream", "condition: test\nagents: [reviewer]");
rule(shared, "legacy", "ttsr_trigger: test\npaths: app/**/*.ts");
rule(local, "camel", "ttsrTrigger: test");
for (const [name, value] of Object.entries({ empty: "[]", scalar: "worker", mixed: "[worker, 1]", broken: "[worker", blank: "['']" })) rule(local, name, `agents: ${value}`);

async function session(id?: string, agent?: string) {
	const previous = process.env;
	process.env = { ...previous, PI_SUBAGENT_ID: id, PI_SUBAGENT_AGENT: agent };
	try {
		const h = harness(app, { trustFile });
		await h.start();
		return h;
	} finally {
		process.env = previous;
	}
}

test("event and query publish only allowed rule source folders, in order", async () => {
	const h = await session();
	const dirs = [shared, join(root, "optional"), local];
	assert.deepEqual((h.emitted.find((e) => e.channel === "pi-layers:resolved")?.data as ResolvedEvent).ruleDirs, dirs);
	assert.deepEqual((h.query() as ResolvedEvent).ruleDirs, dirs);
	assert.deepEqual(view(takeSnapshot(app, { trustFile, appTrusted: false })).ruleDirs, dirs.slice(0, 2));
	assert.deepEqual(view(takeSnapshot(app, { trustFile: join(root, "none"), appTrusted: true })).ruleDirs, [local]);
});

test("stream rules never appear in prompts, pointers or file results; /layers names them", async () => {
	const h = await session("child", "reviewer");
	assert.doesNotMatch((await h.prompt()).systemPrompt, /(stream|legacy|camel)\.md/);
	assert.doesNotMatch((await h.read("a.ts")).join("\n"), /legacy/);
	await h.run("layers");
	const report = h.notices.at(-1)!.message;
	for (const name of ["stream", "legacy", "camel"]) assert.match(report, new RegExp(`${name}\\.md.*TTSR`));
});

test("only matching roles get inline rules, pointers and rearmed path rules", async () => {
	for (const [id, agent] of [["child", "reviewer"], ["child", "worker"], ["child", undefined], [undefined, undefined], ["child", "custom-role"]]) {
		const h = await session(id, agent);
		const { systemPrompt } = await h.prompt();
		assert.ok(systemPrompt.includes("Body: common"));
		assert.equal(systemPrompt.includes("Body: primary"), !id);
		assert.equal(systemPrompt.includes("Body: review"), agent === "reviewer" || agent === "custom-role");
		assert.equal(systemPrompt.includes("on-touch.md"), agent === "reviewer");
		for (const event of ["session_compact", "session_tree"]) {
			assert.equal((await h.read("a.ts")).join("\n").includes("Body: on-touch"), agent === "reviewer");
			assert.equal((await h.prompt()).systemPrompt, systemPrompt);
			await h.fire(event);
		}
	}
});

test("/layers shows excluded roles and warns about invalid lists without hiding those rules", async () => {
	const h = await session("child");
	await h.run("layers");
	const report = h.notices.at(-1)!.message;
	assert.match(report, /review\.md.*agents:.*reviewer.*custom-role/);
	const { systemPrompt } = await h.prompt();
	for (const name of ["empty", "scalar", "mixed", "broken", "blank"]) {
		assert.ok(systemPrompt.includes(`Body: ${name}`));
		assert.match(report, new RegExp(`! .*${name}\\.md.*agents`));
	}
});

test("a YAML error in an earlier field warns about agents; a stream rule is not said to apply to everyone", () => {
	for (const head of ["description: Use this: always", 'description: "open', "junk"]) assert.equal(parseFrontmatter(`---\n${head}\nagents: [reviewer]\n---\nBody`).agents, null);
	assert.equal(parseFrontmatter("---\ndescription: Use this: always\n---\nagents: none").agents, undefined);
});

test("one folder under two spellings is published once, at its first place", () => {
	assert.deepEqual(distinctDirs([shared, local, `${shared}/`]), [shared, local]);
});

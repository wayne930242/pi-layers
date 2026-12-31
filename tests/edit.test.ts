import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DESCRIPTION } from "../src/edit-tool.ts";
import { edit, entries, ids, look, next, NEXT, project, publish, read, ref, refused, save } from "./edit-fixture.ts";
import { git, put } from "./fixture.ts";

const tabs = { words: ["tabs", "indentation"], level: "." };
const replace = { text: "- Use two spaces for indentation.", answer: () => "replace" };

test("look names each level, its bytes and the entries with the words; it writes nothing", async (t) => {
	const { h, wt, main, agent } = project(t, { ".agents/rules/style.md": "---\npaths: '*.py'\n---\nPython takes four spaces, never tabs.\n" });
	put(join(agent, "AGENTS.md"), "Prefer tabs everywhere.\n");
	const report = await look(h, tabs);
	assert.deepEqual(entries(report).map(({ file }) => file.replace(/.*\/agent\//, "agent/")), ["agent/AGENTS.md", "web/AGENTS.md", "web/.agents/rules/style.md"]);
	assert.match(report, /- Use tabs for indentation\./);
	assert.match(report, /user: \d+ \/ \d+/);
	assert.match(report, /web: \d+ \/ 2048 \(chosen\)/);
	assert.equal(ref(main, NEXT), "");
	assert.equal(read(wt, "status", "--porcelain"), "");
	assert.ok(DESCRIPTION.length < 300);
	t.diagnostic(`description ${DESCRIPTION.length} characters, look ${Buffer.byteLength(report)} bytes`);
});

test("look stays under 8 KB and then asks for narrower words", async (t) => {
	const { h, main } = project(t);
	save(main, { "AGENTS.md": Array.from({ length: 300 }, (_, i) => `- Rule ${i} speaks of tabs and other things.\n`).join("") });
	publish(main);
	const report = await look(h, tabs);
	assert.ok(Buffer.byteLength(report) <= 8192);
	assert.match(report, /web\/AGENTS\.md: 300/);
	await refused([main], () => h.tool("layers_edit", { action: "apply", reason: "x", ...replace, answers: [] }), /look first/);
});

test("an edit becomes one commit on agents/next; a second one stacks; no working tree changes", async (t) => {
	const { h, main, wt } = project(t);
	const report = await edit(h, tabs, replace);
	assert.match(report, /Nothing was pushed/);
	assert.equal(next(main), "# Web\n\n- Run the unit tests first.\n- Use two spaces for indentation.\n");
	const first = ref(main, NEXT);
	assert.equal(read(main, "rev-parse", `${first}^`), ref(main, "origin/HEAD"));
	assert.match(read(main, "log", "-1", "--format=%an%n%B", first), /^tester\ndocs: Settle one way of working\n\nDate: \d{4}-\d\d-\d\d$/);
	assert.match(await look(h, { words: ["two spaces"], level: "." }), /agents\/next, not landed/);
	await edit(h, { words: ["unit tests"], level: "." }, { text: "- Run all tests before a commit.", answer: () => "merge" });
	assert.equal(next(main), "# Web\n\n- Run all tests before a commit.\n- Use two spaces for indentation.\n");
	assert.equal(read(main, "rev-parse", `${NEXT}^`), first);
	for (const root of [main, wt]) assert.equal(read(root, "status", "--porcelain"), "");
	assert.match(readFileSync(join(wt, "AGENTS.md"), "utf8"), /Use tabs/);
});

test("refused: a missing answer, an answer without a reason, an entry that is new or changed since look", async (t) => {
	const { h, main } = project(t), apply = (answers: object[]) => h.tool("layers_edit", { action: "apply", reason: "x", text: replace.text, answers });
	const seen = ids(await look(h, tabs), () => "replace");
	await refused([main], () => apply([]), /no answer for:[^]*Use tabs/);
	await refused([main], () => apply([{ ...seen[0], reason: "" }]), /need a reason/);
	save(main, { "AGENTS.md": "- Use tabs for indentation in Go.\n- Never mix tabs and spaces.\n" });
	publish(main);
	await refused([main], () => apply(seen), /no answer for:[^]*in Go[^]*Never mix[^]*another text by now/);
});

test("refused: a budget passed, until as much goes out of the level or the user allows more", async (t) => {
	const long = (word: string) => Array.from({ length: 24 }, (_, i) => `- Topic ${word} number ${i} has a sentence of its own that takes some room here.\n`).join("");
	const { h, main, configure, dir } = project(t, { "AGENTS.md": `${long("alpha")}\n## Old\n\n${long("beta").slice(0, 400).replace(/\n[^\n]*$/, "\n")}` });
	const text = long("gamma").slice(0, 600).replace(/\n[^\n]*$/, "");
	await refused([main], () => edit(h, { words: ["gamma"], level: "." }, { text }), /over its budget of 2\d+\. Take \d+ bytes out of the same level/);
	await refused([main], () => edit(h, { words: ["number 3 "], level: "." }, { text, answer: (e) => (e.includes("beta") ? "remove" : "keep") }), /over its budget/);
	configure({ trusted: [dir], budget: { [main]: 9000 } });
	assert.match(await edit(h, { words: ["gamma"], level: "." }, { text }), /of 9000 bytes/);
});

test("refused: a sentence that stands twice; an older repeat elsewhere is only listed", async (t) => {
	const { h, main } = project(t, { "sub/AGENTS.md": "x\n", ".agents/rules/a.md": "Deploy only from the main branch.\n", ".agents/rules/b.md": "Deploy only from the main branch!\n" });
	await refused([main], () => edit(h, { words: ["nothing at all"], level: "." }, { text: "- Run the `unit tests` first" }), /stands twice[^]*web\/AGENTS\.md:3/);
	assert.match(await edit(h, tabs, replace), /an older repeat: "Deploy only from the main branch/);
});

test("refused: names and links that lead nowhere in the version the text lands on", async (t) => {
	const { h, main, wt } = project(t, { "docs/a.md": "x\n", "src/deep/tool.ts": "x\n" });
	put(join(wt, "docs/only-here.md"), "x");
	const say = (text: string) => edit(h, { words: ["zzz"], level: "." }, { text });
	await refused([main, wt], () => say("See [the notes](docs/none.md), `src/gone/` and `docs/only-here.md`."), /docs\/none\.md[^]*src\/gone\/[^]*docs\/only-here\.md/);
	await say("See [the notes](docs/a.md#top), `src/deep/`, `tool.ts`, `origin/develop`, `/layers` and https://example.com/x.md.");
});

test("forms: a rule with paths, and a stream rule only where an extension runs its samples", async (t) => {
	const { h, main } = project(t), ask = { words: ["migration"], level: "." };
	await edit(h, ask, { form: "rule", file: "db", paths: ["db/**"], text: "Write a down step for each migration." });
	assert.equal(next(main, ".agents/rules/db.md"), "---\npaths:\n  - \"db/**\"\n---\n\nWrite a down step for each migration.\n");
	await edit(h, ask, { text: undefined, answer: () => "remove" });
	assert.throws(() => next(main, ".agents/rules/db.md"), "an emptied rule file goes");
	const stream = { form: "stream", file: "no-force", text: "---\ncondition: push --force\nblocks: [git push --force]\nallows: [git push]\n---\nDo not force a push." };
	await refused([main], () => edit(h, ask, stream), /no extension here runs the samples/);
	let answer = ["allows: git push is caught"];
	h.on("pi-layers:check-stream-rule", (data) => (data as { reply(v: unknown): void }).reply(Promise.resolve(answer)));
	await refused([main], () => edit(h, ask, stream), /git push is caught/);
	answer = [];
	await edit(h, ask, stream);
	assert.match(next(main, ".agents/rules/no-force.md"), /^---\ncondition: push --force\n/);
	await edit(h, ask, { form: "skill", file: "x", text: "---\nname: x\ndescription: Does x.\n---\nDo x." });
	assert.match(next(main, ".agents/skills/x/SKILL.md"), /Do x\./);
});

test("the fresh reader: a finding about the edit blocks, one about older text is listed, a failed call writes nothing", async (t) => {
	const { h, main } = project(t), finding = (...passages: string[]) => JSON.stringify({ findings: [{ kind: "contradiction", passages, why: "both cannot hold" }] });
	let prompt = "";
	h.said = ["please keep this secret remark out of everything"];
	h.reader = (text) => {
		prompt = text;
		return finding("Use two spaces for indentation.", "Run the unit tests first.");
	};
	await refused([main], () => edit(h, tabs, replace), /both cannot hold/);
	assert.match(prompt, /User instructions stay here[^]*Use two spaces[^]*<entry file="web\/AGENTS\.md" answer="replace: it is settled anew">\n- Use tabs/);
	assert.doesNotMatch(prompt, /secret remark/);
	assert.equal(h.readerOptions?.cacheRetention, "none", "a bridge runs such a call apart from its session");
	h.reader = () => finding("Use two spaces ... indentation.", "Run the unit tests first.");
	await refused([main], () => edit(h, tabs, replace), /both cannot hold/);
	h.reader = () => finding("words that stand nowhere");
	await refused([main], () => edit(h, tabs, replace), /quoted text that is not there/);
	h.reader = () => "I see no problem.";
	await refused([main], () => edit(h, tabs, replace), /gave no answer/);
	h.reader = () => { throw new Error("overloaded"); };
	await refused([main], () => edit(h, tabs, replace), /overloaded/);
	h.reader = () => finding("Run the unit tests first.", "User instructions stay here.");
	assert.match(await edit(h, tabs, replace), /about older text, contradiction/);
});

test("after the third refusal the user gets the edit and the findings, and it rests until he speaks", async (t) => {
	const { h, main } = project(t);
	h.reader = () => JSON.stringify({ findings: [{ kind: "lost", passages: ["Use tabs for indentation."], why: "tabs are gone" }] });
	for (let i = 0; i < 2; i++) await assert.rejects(edit(h, tabs, replace), /tabs are gone/);
	assert.equal(h.notices.length, 0);
	await assert.rejects(edit(h, tabs, replace), /third refusal/);
	assert.match(h.notices.at(-1)!.message, /Use two spaces[^]*tabs are gone/);
	h.reader = () => '{"findings":[]}';
	await refused([main], () => edit(h, tabs, replace), /with the user/);
	await h.fire("tool_result", { toolName: "ask_user_question", toolCallId: "q", input: {}, content: [], isError: false });
	await edit(h, tabs, replace);
});

test("three refusals stop edits of that level alone, and a child is told to report to the session above", async (t) => {
	const { h, main } = project(t), before = process.env.PI_SUBAGENT_ID;
	process.env.PI_SUBAGENT_ID = "child";
	t.after(() => { if (before === undefined) delete process.env.PI_SUBAGENT_ID; else process.env.PI_SUBAGENT_ID = before; });
	h.reader = () => JSON.stringify({ findings: [{ kind: "lost", passages: ["Use tabs for indentation."], why: "tabs are gone" }] });
	for (let i = 0; i < 2; i++) await assert.rejects(edit(h, tabs, replace), /tabs are gone/);
	await assert.rejects(edit(h, tabs, replace), /report the edit and the open findings/);
	h.reader = () => '{"findings":[]}';
	await edit(h, { words: ["zzz"], level: "user" }, { text: "Answer in short sentences." });
	assert.equal(ref(main, NEXT), "");
});

test("the commit message never quotes the conversation", async (t) => {
	const { h, main } = project(t);
	h.said = ["Honestly, I hate tabs in this project. Change it."];
	await refused([main], () => edit(h, tabs, { ...replace, reason: "I hate tabs in this project" }), /quotes the conversation/);
	await refused([main], () => edit(h, tabs, { ...replace, reason: "Seen in /Users/someone/web" }), /names a path of this computer/);
	await refused([main], () => edit(h, tabs, { ...replace, text: `- Look into \`${homedir()}\` for tabs.` }), /write "~"/);
});

test("a repository without a base, or with the branch checked out or diverged, is refused with the way out", async (t) => {
	const { h, main, wt, dir } = project(t);
	git(main, "update-ref", "-d", "refs/remotes/origin/HEAD");
	await refused([main], () => edit(h, tabs, replace), /ref unavailable \(origin\/HEAD\); name its base in .*"base"/);
	publish(main);
	await edit(h, tabs, replace);
	const ask = { words: ["unit tests"], level: "." }, change = { text: "- Run all tests.", answer: () => "replace" };
	git(main, "worktree", "add", "-q", join(dir, "delivery"), "agents/next");
	await refused([main], () => edit(h, ask, change), /checked out in .*delivery/);
	git(main, "worktree", "remove", join(dir, "delivery"));
	git(main, "update-ref", "refs/remotes/origin/agents/next", read(main, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "other"));
	assert.match(await look(h, ask), /have diverged/);
	await refused([main, wt], () => edit(h, ask, change), /have diverged/);
	git(main, "update-ref", "refs/remotes/origin/agents/next", NEXT);
	git(main, "update-ref", "-d", NEXT);
	await edit(h, ask, change);
	assert.equal(read(main, "rev-parse", `${NEXT}^`), ref(main, "refs/remotes/origin/agents/next"), "a branch known only from the remote goes on");
});

test("a squash-merged agents/next goes on as a fast-forward, and what the base deleted since stays deleted", async (t) => {
	const { h, main } = project(t);
	await edit(h, tabs, replace);
	const tip = ref(main, NEXT);
	save(main, { "AGENTS.md": next(main) }, "squash");
	save(main, { "AGENTS.md": "# Web\n\n- Run the unit tests first.\n" }, "drop the indentation");
	publish(main);
	assert.match(await look(h, tabs), /Entries \(0\)/);
	await edit(h, { words: ["unit tests"], level: "." }, { text: "- Run all tests.", answer: () => "replace" });
	assert.equal(next(main), "# Web\n\n- Run all tests.\n");
	assert.deepEqual(read(main, "rev-list", "--parents", "-1", `${NEXT}^`).split(" ").slice(1), [tip, ref(main, "origin/HEAD")]);
});

test("a moved base is taken in; a conflict is settled in one edit, and no merge driver or hook of the repository runs", async (t) => {
	const { h, main, dir } = project(t), ran = join(dir, "ran"), spy = join(dir, "spy");
	put(spy, `#!/bin/sh\ntouch '${ran}'\n`);
	chmodSync(spy, 0o755);
	save(main, { ".gitattributes": "*.md merge=spy\n" });
	publish(main);
	git(main, "config", "merge.spy.driver", `'${spy}'`);
	git(main, "config", "hook.spy.command", `'${spy}'`);
	git(main, "config", "hook.spy.event", "reference-transaction");
	put(join(main, ".git/info/attributes"), "*.md merge=spy\n");
	put(join(main, ".git/hooks/reference-transaction"), `#!/bin/sh\ntouch '${ran}'\n`);
	chmodSync(join(main, ".git/hooks/reference-transaction"), 0o755);
	await edit(h, tabs, replace);
	assert.ok(!existsSync(ran), "no hook ran");
	save(main, { "other.md": "x\n", "AGENTS.md": "# Web\n\nNew head line.\n\n- Run the unit tests first.\n- Use tabs for indentation.\n" });
	publish(main);
	const base = ref(main, "origin/HEAD"), ask = { words: ["unit tests"], level: "." };
	put(ran, "");
	rmSync(ran);
	await edit(h, ask, { text: "- Run all tests.", answer: () => "replace" });
	assert.equal(next(main), "# Web\n\nNew head line.\n\n- Run all tests.\n- Use two spaces for indentation.\n");
	assert.equal(read(main, "merge-base", NEXT, "origin/HEAD"), base);
	save(main, { "AGENTS.md": "# Web\n\nNew head line.\n\n- Run the unit tests first.\n- Use tabs for indentation, always.\n" });
	publish(main);
	rmSync(ran);
	const report = await look(h, { words: ["zzz"], level: "." });
	assert.match(report, /did not merge/);
	assert.deepEqual(entries(report).map(({ text, note }) => [text.split("\n")[0], note?.slice(0, 9)]), [["- Run all tests.", "open edit"], ["- Use two spaces for indentation.", "open edit"], ["- Run the unit tests first.", "agents/ne"]]);
	await edit(h, { words: ["always"], level: "." }, { text: "- Indent with two spaces, always.", answer: (e) => (e.includes("all tests") ? "keep" : "replace") });
	assert.equal(next(main).includes("Run the unit"), false);
	assert.match(next(main), /- Indent with two spaces, always\./);
	assert.match(next(main), /- Run all tests\./);
	assert.doesNotMatch(next(main), /<<<<|always\.\n- Use/);
	assert.ok(!existsSync(ran), "no driver ran");
});

test("target branch writes this checkout from the base's text and leaves it uncommitted", async (t) => {
	const { h, main, wt } = project(t);
	save(main, { "AGENTS.md": "# Web\n\n- Run the unit tests first.\n- Use tabs for indentation.\n- Newer statement of the base.\n" });
	publish(main);
	await edit(h, { ...tabs, target: "branch" }, replace);
	assert.equal(readFileSync(join(wt, "AGENTS.md"), "utf8"), "# Web\n\n- Run the unit tests first.\n- Use two spaces for indentation.\n- Newer statement of the base.\n");
	assert.equal(read(wt, "status", "--porcelain"), "M AGENTS.md");
	assert.equal(ref(main, NEXT), "");
	assert.equal(read(main, "status", "--porcelain"), "");
	await edit(h, { words: ["unit tests"], level: ".", target: "branch" }, { text: "- Run all tests.", answer: () => "replace" });
	assert.match(readFileSync(join(wt, "AGENTS.md"), "utf8"), /all tests\.\n- Use two spaces/);
});

test("names that are no fault of the edit pass: ignored folders, names an old entry had, files each project has", async (t) => {
	const { h, main } = project(t, { ".gitignore": "dist/\nnode_modules/\n", "AGENTS.md": "- Build with `tools/gone.sh` first.\n" });
	await edit(h, { words: ["zzz"], level: "." }, { text: "- Never commit `dist/` or `node_modules/`; see [100%](docs/../.gitignore)." });
	await edit(h, { words: ["Build"], level: "." }, { text: "- Build with `tools/gone.sh`, always first.", answer: () => "replace" });
	assert.match(next(main), /always first/);
	await refused([main], () => edit(h, { words: ["zzz"], level: "." }, { text: "- See [the plan](docs/100%.md)." }), /names docs\/100%\.md/);
	await edit(h, { words: ["zzz"], level: "user" }, { text: "Read the project's `CLAUDE.md` and `docs/none.md` first." });
});

test("a trailer of the same name in the history, made by others, is left alone", async (t) => {
	const { h, main } = project(t);
	save(main, {}, "Clean up\n\nRemoves: 50% of the code");
	publish(main);
	await edit(h, tabs, replace);
	const report = await look(h, tabs);
	assert.match(report, /Entries \(1\)/);
	assert.doesNotMatch(report, /owed|wait/);
});

test("an edit that is open while the base renames the file goes to the file pi picks now", async (t) => {
	const { h, main } = project(t);
	await edit(h, tabs, replace);
	git(main, "rm", "-q", "AGENTS.md");
	save(main, { "CLAUDE.md": "# Web project\n\nA new and longer introduction to the whole thing.\n\n- Something quite different stands here.\n- Use tabs for indentation.\n- Deploy from main.\n" });
	publish(main);
	assert.deepEqual(entries(await look(h, { ...tabs, words: ["zzz"] })).map(({ file, text }) => [file, text.split("\n")[0]]), [["web/CLAUDE.md", "- Use two spaces for indentation."], ["web/CLAUDE.md", "- Use tabs for indentation."]]);
	await edit(h, tabs, { answer: (entry) => (entry.includes("tabs") ? "remove" : "keep") });
	assert.throws(() => next(main), "no AGENTS.md that would hide it");
	assert.match(next(main, "CLAUDE.md"), /Deploy from main\.\n- Use two spaces for indentation\.\n$/);
});

test("an edit that is open stays open when the base renames the file and changes the same line", async (t) => {
	const lines = Array.from({ length: 12 }, (_, i) => `- Statement ${i} of the project that stays as it is.\n`).join("");
	const { h, main } = project(t, { "AGENTS.md": `# Web\n\n${lines}- Use tabs for indentation.\n` });
	await edit(h, { ...tabs, level: "." }, replace);
	git(main, "mv", "AGENTS.md", "CLAUDE.md");
	save(main, { "CLAUDE.md": `# Web\n\n${lines}- Use tabs for indentation, always.\n` });
	publish(main);
	assert.deepEqual(entries(await look(h, { words: ["zzz"], level: "." })).map(({ file, text }) => [file, text.split("\n")[0]]), [["web/CLAUDE.md", "- Use two spaces for indentation."]]);
	await edit(h, { words: ["release"], level: "." }, { text: "- Write release notes for users.", answer: () => "keep" });
	assert.match(next(main, "CLAUDE.md"), /two spaces[^]*release notes/);
});

test("target branch works in another checkout when the level lies there", async (t) => {
	const { main, wt, session } = project(t), h = session(main);
	await edit(h, { ...tabs, level: wt, target: "branch" }, replace);
	assert.match(readFileSync(join(wt, "AGENTS.md"), "utf8"), /two spaces/);
	assert.equal(read(main, "status", "--porcelain"), "");
	assert.equal(ref(main, NEXT), "");
});

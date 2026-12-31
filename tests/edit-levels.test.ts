import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { edit, entries, ids, look, next, NEXT, project, publish, read, ref, refused, repository, save, workspace } from "./edit-fixture.ts";
import { git, put } from "./fixture.ts";

/** An umbrella with two submodules that say the same, and an old worktree of the first one. */
function umbrella(t: TestContext) {
	const space = workspace(t), root = join(space.dir, "umbrella"), wt = join(space.dir, "wt-a");
	repository(root, { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"name":"umbrella"}' });
	for (const name of ["a", "b"]) {
		const source = join(space.dir, `${name}-source`);
		repository(source, { "AGENTS.md": `Project ${name} intro line.\n\n- Merge by squash, with one approval.\n` });
		git(root, "submodule", "add", "-q", source, `apps/${name}`);
		const checkout = join(root, "apps", name);
		git(checkout, "config", "user.name", "tester");
		git(checkout, "config", "user.email", "tester@example.invalid");
		publish(checkout);
	}
	save(root);
	publish(root);
	const a = join(root, "apps/a"), b = join(root, "apps/b");
	git(a, "worktree", "add", "-qb", "feature", wt);
	return { ...space, root, a, b, wt, h: space.session(wt) };
}
/** Brings `agents/next` into the base by a squash. */
function land(root: string, path = "AGENTS.md") {
	save(root, { [path]: next(root, path) }, "squash");
	publish(root);
}

test("a statement moved up: both copies are shown, then owed until the new wording landed and they are gone", async (t) => {
	const { h, root, a, b, wt } = umbrella(t), ask = { words: ["squash"], level: root };
	assert.deepEqual(entries(await look(h, ask)).map(({ file }) => file), ["a/AGENTS.md", "b/AGENTS.md"]);
	const report = await edit(h, ask, { text: "- Merge by squash, with one approval.", answer: () => "replace" });
	assert.match(report, /Owed once this has landed/);
	assert.equal(next(root), "Umbrella intro line.\n\n- Merge by squash, with one approval.\n");
	assert.deepEqual([ref(a, NEXT), ref(b, NEXT)], ["", ""]);
	assert.deepEqual(read(root, "log", "-1", "--format=%(trailers:key=Removes,valueonly)", NEXT).split("\n").map((line) => line.replace(/ \w+$/, "")), ["apps/a AGENTS.md", "apps/b AGENTS.md"]);

	const early = await look(h, ask), copies = (text: string) => ids(text, (entry) => (/^[ab]\//.test(entry) ? "remove" : "keep"));
	assert.match(early, /2 removals wait/);
	await refused([root, a, b], () => h.tool("layers_edit", { action: "apply", reason: "x", answers: copies(early) }), /has not landed yet/);
	land(root);
	const due = await look(h, { ...ask, words: ["nothing here"] });
	assert.match(due, /Removals still owed/);
	assert.equal(entries(due).length, 2);
	await edit(h, ask, { answer: (entry) => (/^a\//.test(entry) ? "remove" : "keep") });
	assert.doesNotMatch(next(a), /squash/);
	assert.deepEqual(entries(await look(h, { ...ask, words: ["nothing here"] })).map(({ file }) => file), ["b/AGENTS.md"]);

	// A ref that cannot move leaves the first commit standing, and the report says so.
	await edit(h, { words: ["Project"], level: root }, { answer: () => "keep", text: "- Another statement for everyone." });
	git(a, "update-ref", "-d", NEXT);
	const lock = join(read(b, "rev-parse", "--absolute-git-dir"), "refs/heads/agents");
	mkdirSync(lock, { recursive: true });
	writeFileSync(join(lock, "next.lock"), "");
	const again = await look(h, { ...ask, words: ["squash"] });
	await assert.rejects(h.tool("layers_edit", { action: "apply", reason: "Drop the copies", answers: copies(again) }), /apps\/b agents\/next .*was not written[^]*These stand:[^]*apps\/a agents\/next/);
	assert.ok(ref(a, NEXT));
	for (const place of [a, b, wt]) assert.equal(read(place, "status", "--porcelain"), "");
});

test("acceptance: placed in the umbrella and landed, it reaches a session in another old worktree", async (t) => {
	const { h, root, b, dir, session } = umbrella(t), other = join(dir, "wt-b");
	git(b, "worktree", "add", "-qb", "old", other);
	await edit(h, { words: ["release notes"], level: root }, { text: "- Write release notes for users." });
	land(root);
	git(root, "checkout", "-q", "--detach", "HEAD^");
	const late = session(other);
	await late.start();
	const { systemPrompt } = await late.prompt([{ path: join(other, "AGENTS.md"), content: readFileSync(join(other, "AGENTS.md"), "utf8") }]);
	assert.equal(systemPrompt.split("Write release notes for users.").length, 2);
});

test("the user level: a plain file is replaced in place, also from outside any repository, and project copies are shown", async (t) => {
	const { h, main, session, dir, agent, userText } = project(t);
	assert.deepEqual(entries(await look(h, { words: ["tabs"], level: "user" })).map(({ file }) => file), ["web/AGENTS.md"]);
	mkdirSync(join(dir, "plain"));
	const lone = session(join(dir, "plain")), mode = statSync(join(agent, "AGENTS.md")).mode;
	await edit(lone, { words: ["stay here"], level: "user" }, { text: "Answer in short sentences.", answer: () => "replace" });
	assert.equal(userText(), "Answer in short sentences.\n");
	assert.equal(statSync(join(agent, "AGENTS.md")).mode, mode);
	assert.equal(ref(main, NEXT), "");
	const seen = await look(lone, { words: ["short sentences"], level: "user" });
	lone.reader = () => {
		writeFileSync(join(agent, "AGENTS.md"), "Someone else was faster.\n");
		return '{"findings":[]}';
	};
	await assert.rejects(lone.tool("layers_edit", { action: "apply", reason: "x", text: "Too late.", answers: ids(seen) }), /changed meanwhile[^]*Nothing was written/);
	assert.equal(userText(), "Someone else was faster.\n");
});

test("a generated user file: new wording goes to the first source, a later one changes only where an entry goes", async (t) => {
	const { h, dir, agent, configure, userText } = project(t), own = join(dir, "own.md"), shared = join(dir, "shared", "base.md");
	put(own, "Private line of the user.\n");
	repository(join(dir, "shared"), { "base.md": "- Shared line on commits.\n- Another shared line.\n" });
	configure({ trusted: [dir], sources: { [join(agent, "AGENTS.md")]: [own, shared] } });
	const before = userText(), ask = { words: ["commits"], level: "user" };
	await edit(h, ask, { text: "Commit in small steps.", answer: () => "keep" });
	assert.equal(readFileSync(own, "utf8"), "Private line of the user.\n\nCommit in small steps.\n");
	assert.equal(ref(join(dir, "shared"), NEXT), "");
	await edit(h, ask, { text: "Sign each commit.", answer: (entry) => (entry.includes("Shared") ? "replace" : "keep") });
	assert.match(readFileSync(own, "utf8"), /Sign each commit\.\n$/);
	assert.equal(next(join(dir, "shared"), "base.md"), "- Another shared line.\n", "a source in a repository goes through its agents/next");
	assert.equal(readFileSync(shared, "utf8"), "- Shared line on commits.\n- Another shared line.\n");
	assert.equal(userText(), before);
});

test("a statement moved from the user to a project: his file waits for the landing, and the commit names no local path", async (t) => {
	const { h, main, agent, userText } = project(t), ask = { words: ["changelog"], level: "." };
	put(join(agent, "AGENTS.md"), "Stay brief.\n\nKeep a changelog in every web project.\n");
	await edit(h, ask, { text: "- Keep a changelog for this project.", answer: () => "replace" });
	assert.match(userText(), /changelog/);
	assert.match(read(main, "log", "-1", "--format=%B", NEXT), /\nRemoves: user AGENTS\.md [0-9a-f]{8}$/);
	land(main);
	await edit(h, ask, { answer: (entry) => (entry.includes("every web project") ? "remove" : "keep") });
	assert.equal(userText(), "Stay brief.\n");
	assert.match(await look(h, { words: ["zzz"], level: "." }), /Entries \(0\):\n\nNow apply/);
});

test("plain edits of governed files are blocked and name the tool", async (t) => {
	const { h, main, wt, dir, agent, configure } = project(t, { ".pi/layer.json": '{"context":["AGENTS.md","docs/house.md"],"rules":["house"]}', "docs/house.md": "House.\n", "sub/AGENTS.md": "Sub.\n", "docs/free.md": "Free.\n" });
	const source = join(dir, "source.md");
	put(source, "x\n");
	symlinkSync("AGENTS.md", join(wt, "LINK.md"));
	configure({ trusted: [dir], sources: { [join(agent, "AGENTS.md")]: [source] } });
	const blocked = async (path: string, toolName = "edit") => /layers_edit/.test(((await h.fire("tool_call", { toolName, input: { path } })) as { reason?: string } | undefined)?.reason ?? "");
	await h.start();
	for (const path of ["AGENTS.md", "LINK.md", "docs/house.md", "house/new.md", ".agents/rules/new.md", "AGENTS.override.md", join(main, "AGENTS.md"), join(agent, "AGENTS.md"), source]) assert.ok(await blocked(path, "write"), path);
	for (const path of ["docs/free.md", "CLAUDE.md", "src/x.ts", "sub/AGENTS.md"]) assert.ok(!(await blocked(path)), path);
	assert.ok(!(await blocked("AGENTS.md", "read")));
	await h.prompt([{ path: join(wt, "sub/AGENTS.md"), content: "Sub.\n" }]);
	assert.ok(await blocked("sub/AGENTS.md"), "a nested file the session loaded");
	h.active = ["edit"];
	assert.ok(!(await blocked("AGENTS.md")), "only where the tool is active");
	h.active = ["edit", "layers_edit"];
	save(wt, { "AGENTS.md": "one\n" });
	save(main, { "AGENTS.md": "two\n" });
	assert.throws(() => git(wt, "merge", "main"));
	assert.ok(!(await blocked("AGENTS.md")), "an unresolved merge is edited by hand");
	git(main, "update-ref", "-d", "refs/remotes/origin/HEAD");
	assert.ok(!(await blocked(join(main, "AGENTS.md"))), "no base");
	assert.ok(await blocked(join(agent, "AGENTS.md")));
});

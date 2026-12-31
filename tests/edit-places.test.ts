import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { edit, entries, ids, look, next, NEXT, project, publish, read, ref, refused, repository, save, umbrella, workspace } from "./edit-fixture.ts";
import { git, put } from "./fixture.ts";

// Where an edit goes when the file is behind a link, in a submodule, not loaded by this session, or in a repository nobody trusts.

const notes = "- Write release notes for users.", ask = (level: string) => ({ words: ["release notes"], level });
const rule = { form: "rule", paths: ["db/**"], text: "Write a down step for each migration." };

test("a level whose file this session does not load keeps its text", async (t) => {
	const { h, root } = umbrella(t, { "AGENTS.md": "# Umbrella\n\n- One old statement.\n" });
	await edit(h, ask(root), { text: notes });
	assert.equal(next(root), `# Umbrella\n\n- One old statement.\n${notes}\n`);
});

test("a level that has CLAUDE.md gets no AGENTS.md beside it, which would hide it", async (t) => {
	const { h, root } = umbrella(t, { "CLAUDE.md": "- One old statement.\n", ".pi/layer.json": "{}" });
	await edit(h, ask(root), { text: notes });
	assert.throws(() => next(root));
	assert.equal(next(root, "CLAUDE.md"), `- One old statement.\n${notes}\n`);
});

test("a file this session does not load counts in full for the budget", async (t) => {
	const long = Array.from({ length: 40 }, (_, i) => `- Statement number ${i} of the umbrella takes some room of its own.\n`).join("");
	const { h, root } = umbrella(t, { "AGENTS.md": long });
	await refused([root], () => edit(h, ask(root), { text: notes }), /over its budget/);
	await edit(h, { words: ["number 7 ", ...ask(root).words], level: root }, { text: notes, answer: () => "replace" });
	assert.doesNotMatch(next(root), /number 7 /);
});

/** A repository whose `.agents/<name>` is a link to another folder. */
function linked(t: Parameters<typeof project>[0], name: string, target: string, files: Record<string, string>) {
	const space = project(t, files);
	mkdirSync(join(space.main, ".agents"));
	symlinkSync(target, join(space.main, ".agents", name));
	save(space.main);
	publish(space.main);
	return space;
}

test("a rule in a linked folder goes to the folder the link names, and the link stays", async (t) => {
	const { h, main } = linked(t, "rules", "../.claude/rules", { ".claude/rules/one.md": "Rule one says something.\n" });
	await edit(h, { words: ["migration"], level: "." }, { ...rule, file: "db" });
	assert.match(next(main, ".claude/rules/db.md"), /down step/);
	assert.match(read(main, "ls-tree", NEXT, ".agents/rules"), /^120000/);
	await refused([main], () => edit(h, { words: ["migration"], level: "." }, { ...rule, file: "one", answer: () => "keep" }), /is no rule with paths/);
});

test("a skill in a linked folder: an existing one is refused, a new one goes where the link leads", async (t) => {
	const text = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\nDo it.`, { h, main } = linked(t, "skills", "../skills", { "skills/one/SKILL.md": text("one") });
	await refused([main], () => edit(h, { words: ["zzz"], level: "." }, { form: "skill", file: "one", text: text("one") }), /the skill one exists/);
	await edit(h, { words: ["zzz"], level: "." }, { form: "skill", file: "two", text: text("two") });
	assert.match(next(main, "skills/two/SKILL.md"), /Does two/);
	assert.match(read(main, "ls-tree", NEXT, ".agents/skills"), /^120000/);
});

test("target branch never writes over a rule in a linked folder, uncommitted text included", async (t) => {
	const { h, main, wt } = linked(t, "rules", "../.claude/rules", { ".claude/rules/db.md": "---\npaths: db/**\n---\nRule one says something.\n" });
	git(wt, "merge", "-q", "main");
	const file = join(wt, ".claude/rules/db.md"), mine = `${readFileSync(file, "utf8")}\nMy own line, not committed.\n`;
	put(file, mine);
	await edit(h, { words: ["migration"], level: ".", target: "branch" }, { form: "rule", file: "db", text: rule.text });
	assert.equal(readFileSync(file, "utf8"), `${mine}\n${rule.text}\n`);
	put(join(wt, ".claude/rules/other.txt"), "x");
	assert.equal(ref(main, NEXT), "");
});

test("a listed file in a submodule is shown, and its own agents/next takes the edit", async (t) => {
	const { h, root, a } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"context":["AGENTS.md","apps/a/docs/house.md"]}' });
	const look1 = { words: ["ticket"], level: root }, same = "House rule a: name every branch after its ticket.";
	assert.deepEqual(entries(await look(h, look1)).map(({ file }) => file), ["umbrella/apps/a/docs/house.md"]);
	await refused([root, a], () => edit(h, look1, { text: same, answer: () => "keep" }), /stands twice/);
	await edit(h, look1, { answer: () => "remove" });
	assert.equal(next(a, "docs/house.md").includes("ticket"), false);
	assert.equal(ref(root, NEXT), "");
});

test("a listed file behind a linked folder is shown and changed in place of the link", async (t) => {
	const { h, main } = project(t, { ".pi/layer.json": '{"context":["AGENTS.md","docs/house.md"]}', "shared/house.md": "House rule: name every branch after its ticket.\n" });
	symlinkSync("shared", join(main, "docs"));
	save(main);
	publish(main);
	const ask = { words: ["ticket"], level: "." };
	assert.deepEqual(entries(await look(h, ask)).map(({ file }) => file), ["web/shared/house.md"]);
	await edit(h, ask, { text: "Name every branch after its ticket and its owner.", answer: () => "replace" });
	assert.equal(next(main, "shared/house.md"), "Name every branch after its ticket and its owner.\n");
});

test("two edits landed by one squash free the removals the first one owes", async (t) => {
	const { h, root, a } = umbrella(t), ask = { words: ["squash"], level: root };
	await edit(h, ask, { text: "- Merge by squash, with one approval.", answer: () => "replace" });
	await edit(h, { words: ["release notes"], level: root }, { text: notes });
	save(root, { "AGENTS.md": next(root) }, "both at once");
	publish(root);
	await edit(h, ask, { answer: (entry) => (entry.includes("/apps/") ? "remove" : "keep") });
	assert.doesNotMatch(next(a), /squash/);
});

test("refused: a sentence that a nested file of the repository has already", async (t) => {
	const { h, main } = project(t, { "sub/AGENTS.md": `# Sub\n\n${notes}\n` });
	let prompt = "";
	h.reader = (text) => {
		prompt = text;
		return '{"findings":[]}';
	};
	await refused([main], () => edit(h, ask("."), { text: notes, answer: () => "keep" }), /stands twice[^]*sub\/AGENTS\.md/);
	await edit(h, ask("."), { text: "- Release notes name the ticket.", answer: () => "keep" });
	assert.match(prompt, /- a session at web\/sub\/AGENTS\.md: .*web\/sub\/AGENTS\.md/);
});

test("target branch commits nothing in a submodule", async (t) => {
	const { root, a, b, session } = umbrella(t), h = session(root);
	await refused([root, a, b], () => edit(h, { words: ["squash"], level: root, target: "branch" }, { text: "- Merge by squash, with one approval.", answer: () => "replace" }), /is not in this checkout/);
});

test("text of a repository nobody trusts is neither shown nor given to the reader", async (t) => {
	const { root, dir, configure, session } = umbrella(t);
	configure({ trusted: [join(dir, "elsewhere")] });
	const h = session(root);
	let prompt = "";
	h.reader = (text) => {
		prompt = text;
		return '{"findings":[]}';
	};
	const report = await look(h, { words: ["squash"], level: root });
	assert.match(report, /apps\/a: not trusted, not searched/);
	assert.equal(report.match(/Only the user decides whom to trust/g)?.length, 1);
	assert.doesNotMatch(report, /Merge by squash/);
	await edit(h, { words: ["squash"], level: root }, { text: notes });
	assert.match(prompt, /release notes/);
	assert.doesNotMatch(prompt, /Merge by squash/);
});

test("the user level reads a repository that `base` names only when it is trusted", async (t) => {
	const { dir, configure, session } = workspace(t);
	for (const name of ["own", "foreign"]) repository(join(dir, name), { "AGENTS.md": `- Squash in ${name}.\n` });
	const base = { [join(dir, "foreign")]: "origin/HEAD" };
	configure({ trusted: [join(dir, "own")], base });
	const seen = async () => entries(await look(session(join(dir, "own")), { words: ["squash"], level: "user" })).map(({ file }) => file);
	assert.deepEqual(await seen(), ["own/AGENTS.md"]);
	configure({ trusted: [join(dir, "own"), join(dir, "foreign")], base });
	assert.deepEqual((await seen()).sort(), ["foreign/AGENTS.md", "own/AGENTS.md"]);
});

test("two repositories of one folder name both show an entry they share", async (t) => {
	const { dir, configure, session } = workspace(t), web = ["x", "y"].map((name) => join(dir, name, "web"));
	for (const root of web) {
		put(join(root, "k"), "");
		repository(root, { "AGENTS.md": "- Merge by squash, with one approval.\n- Another line.\n" });
	}
	configure({ trusted: web });
	const h = session(web[0]!), seen = await look(h, { words: ["squash"], level: "user" });
	assert.equal(new Set(entries(seen).map(({ id }) => id)).size, 2);
	await h.tool("layers_edit", { action: "apply", reason: "Drop the copies", answers: ids(seen, () => "remove") });
	for (const root of web) assert.equal(next(root), "- Another line.\n");
});

test("a relative level is meant from the session's folder, for both targets", async (t) => {
	const { dir, session } = workspace(t), root = join(dir, "umb"), source = join(dir, "source");
	repository(root, { "AGENTS.md": "Umbrella.\n" });
	repository(source, { "AGENTS.md": "Foo project.\n", "foo/x.py": "x\n" });
	git(root, "submodule", "add", "-q", source, "foo");
	publish(join(root, "foo"));
	save(root);
	publish(root);
	await edit(session(root), { words: ["ruff"], level: "foo", target: "branch" }, { text: "- Foo uses ruff." });
	assert.equal(read(join(root, "foo"), "status", "--porcelain", "-uall"), "M AGENTS.md");
});

test("an open edit of a file the base deleted and new text for it both stay, the header first", async (t) => {
	const { h, main } = project(t, { ".agents/rules/db.md": "---\npaths: ['db/**']\n---\n\n- Write a down step.\n- Name the ticket.\n" }), ask = { words: ["down step"], level: "." };
	await edit(h, ask, { form: "rule", file: "db", text: "- Write a down step and test it.", answer: () => "replace" });
	git(main, "rm", "-q", ".agents/rules/db.md");
	save(main);
	publish(main);
	await edit(h, ask, { form: "rule", file: "db", paths: ["db/**"], text: "- Name the ticket in each migration.", answer: () => "keep" });
	assert.match(next(main, ".agents/rules/db.md"), /^---\npaths:[^]*---\n[^]*Name the ticket in each migration/);
	assert.match(next(main, ".agents/rules/db.md"), /Write a down step and test it/);
});

/** A statement of both submodules moved up, not landed yet. */
async function movedUp(t: Parameters<typeof umbrella>[0]) {
	const space = umbrella(t), ask = { words: ["squash"], level: space.root };
	await edit(space.h, ask, { text: "- Merge by squash, with one approval.", answer: () => "replace" });
	const land = () => {
		save(space.root, { "AGENTS.md": next(space.root) }, "squash");
		publish(space.root);
	};
	return { ...space, ask, land, own: (entry: string) => entry.startsWith("umbrella/AGENTS"), seen: () => look(space.h, { words: ["zzz"], level: space.root }) };
}

test("wording taken back before it landed frees no removal", async (t) => {
	const { h, root, ask, own, seen, land } = await movedUp(t);
	assert.match(await seen(), /2 removals wait/);
	await edit(h, ask, { answer: (entry) => (own(entry) ? "remove" : "keep") });
	assert.doesNotMatch(await seen(), /owed|wait/);
	await edit(h, { words: ["release notes"], level: root }, { text: notes });
	land();
	assert.doesNotMatch(await seen(), /owed|wait/);
});

test("wording reworded before it landed still frees the removals", async (t) => {
	const { h, ask, own, seen, land } = await movedUp(t);
	await edit(h, ask, { text: "- Squash each branch after one approval of a colleague.", answer: (entry) => (own(entry) ? "replace" : "keep") });
	assert.match(await seen(), /2 removals wait/);
	land();
	assert.match(await seen(), /still owed[^]*apps\/a[^]*apps\/b/);
});

test("wording reworded and then taken back frees no removal either", async (t) => {
	const { h, ask, own, seen } = await movedUp(t);
	await edit(h, ask, { text: "- Squash each branch after one approval of a colleague.", answer: (entry) => (own(entry) ? "replace" : "keep") });
	await edit(h, ask, { answer: (entry) => (own(entry) ? "remove" : "keep") });
	assert.doesNotMatch(await seen(), /owed|wait/);
});

/** How `agents/next` gets into the base. */
const deliver = {
	squash: (root: string) => save(root, { "AGENTS.md": next(root) }, "squash"),
	merge: (root: string) => git(root, "merge", "-q", "--no-ff", "-m", "Merge agents/next", "agents/next"),
	"fast-forward": (root: string) => git(root, "merge", "-q", "--ff-only", "agents/next"),
};
const moved = "- Squash each branch after one approval of a colleague.";

for (const [how, land] of Object.entries(deliver)) {
	test(`${how}: wording taken back frees no removal, wording that landed does`, async (t) => {
		const { h, root, ask, own, seen } = await movedUp(t);
		await edit(h, ask, { answer: (entry) => (own(entry) ? "remove" : "keep") });
		await edit(h, { words: ["release notes"], level: root }, { text: notes });
		land(root);
		publish(root);
		assert.doesNotMatch(await seen(), /owed|wait/);
		await edit(h, ask, { text: moved, answer: () => "replace" });
		assert.match(await seen(), /2 removals wait/);
		land(root);
		publish(root);
		assert.match(await seen(), /still owed[^]*apps\/a[^]*apps\/b/);
	});

	test(`${how}: removals wait through a conflict with the base until the wording is in it`, async (t) => {
		const { h, root, a, b } = umbrella(t, { "AGENTS.md": "- Umbrella intro line.\n" }), seen = () => look(h, { words: ["zzz"], level: root });
		await edit(h, { words: ["squash"], level: root }, { text: moved, answer: () => "replace" });
		save(root, { "AGENTS.md": "- Umbrella intro line.\n- Another bullet.\n" });
		publish(root);
		assert.match(await seen(), /open edit[^]*2 removals wait/);
		await edit(h, { words: ["release notes"], level: root }, { text: notes, answer: () => "keep" });
		assert.match(await seen(), /2 removals wait/);
		await refused([root, a, b], async () => h.tool("layers_edit", { action: "apply", reason: "x", answers: ids(await look(h, { words: ["squash"], level: root }), (entry) => (entry.includes("/apps/") ? "remove" : "keep")) }), /has not landed yet/);
		land(root);
		publish(root);
		assert.match(await seen(), /still owed/);
	});
}

test("wording taken back while other wording is added, or while a conflict is settled, frees no removal", async (t) => {
	const { h, root, ask, own, seen, land } = await movedUp(t), back = { text: notes, answer: (entry: string) => (own(entry) ? "remove" : "keep") };
	await edit(h, ask, back);
	assert.doesNotMatch(await seen(), /owed|wait/);
	land();
	assert.doesNotMatch(await seen(), /owed|wait/);
	await edit(h, ask, { text: moved, answer: () => "replace" });
	save(root, { "AGENTS.md": `${notes}\n- Another bullet.\n` });
	publish(root);
	await edit(h, ask, { ...back, text: "- Name the ticket in each branch." });
	land();
	assert.doesNotMatch(await seen(), /owed|wait/);
});

const squash = "- Merge by squash, with one approval.", zzz = (root: string) => ({ words: ["zzz"], level: root });

test("a wider condition of a stream rule has to land before the copy it covers may go", async (t) => {
	const rule = (condition: string) => `---\ncondition: ${condition}\nblocks: [git push --force]\nallows: [git push]\n---\nDo not overwrite the history of a shared branch.`;
	const { h, root, a } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"rules":[".pi/rules"]}', ".pi/rules/no-force.md": `${rule("push --force")}\n` });
	h.on("pi-layers:check-stream-rule", (data) => (data as { reply(value: unknown): void }).reply([]));
	save(a, { "AGENTS.md": "- Never push a refspec with a leading plus sign; it rewrites shared history.\n" });
	publish(a);
	await edit(h, { words: ["history", "condition"], level: root }, { form: "stream", file: "no-force", text: rule("push (--force|.* \\+)"), answer: () => "replace" });
	assert.match(await look(h, zzz(root)), /1 removal waits/);
	deliver["fast-forward"](root);
	publish(root);
	assert.match(await look(h, zzz(root)), /still owed[^]*plus sign/);
});

test("a statement moved to a wider heading has to land there before its copies may go", async (t) => {
	const { h, root } = umbrella(t, { "AGENTS.md": `# All projects\n\n- Umbrella intro line.\n\n# Only project b\n\n${squash}\n` });
	await edit(h, { words: ["squash"], level: root }, { text: squash, under: "All projects", answer: (entry) => (entry.includes("apps/b") ? "remove" : "replace") });
	assert.match(await look(h, zzz(root)), /2 removals wait/);
});

test("a copy merged a second time waits for the second wording too", async (t) => {
	const { h, root, a } = umbrella(t), ask = { words: ["squash"], level: root };
	save(a, { "AGENTS.md": "- Merge by squash, with one approval, after the changelog has its line.\n" });
	publish(a);
	await edit(h, ask, { text: squash, answer: () => "merge" });
	deliver["fast-forward"](root);
	publish(root);
	await edit(h, ask, { text: "- Add a line to the changelog before each merge.", answer: (entry) => (entry.includes("apps/a") ? "merge" : "keep") });
	const found = await look(h, zzz(root));
	assert.match(found, /1 removal waits/);
	assert.doesNotMatch(found.slice(found.indexOf("still owed")), /after the changelog/);
	await refused([a], async () => h.tool("layers_edit", { action: "apply", reason: "x", answers: ids(await look(h, ask), (entry) => (entry.includes("apps/a") ? "remove" : "keep")) }), /has not landed yet/);
});

test("a statement that went up and came back down is not offered for removal in both places", async (t) => {
	const { h, root, a, b } = umbrella(t), ask = { words: ["squash"], level: root };
	await edit(h, ask, { text: squash, answer: () => "replace" });
	deliver["fast-forward"](root);
	publish(root);
	await edit(h, ask, { answer: (entry) => (entry.startsWith("umbrella/AGENTS") ? "keep" : "remove") });
	for (const repo of [a, b]) {
		git(repo, "checkout", "-q", "--detach");
		deliver["fast-forward"](repo);
		publish(repo);
	}
	await edit(h, { ...ask, level: a }, { text: squash, answer: () => "replace" });
	deliver["fast-forward"](a);
	publish(a);
	assert.doesNotMatch(await look(h, zzz(a)), /still owed/);
	assert.match(await look(h, { ...ask, level: a }), /Entries \(2\)/);
});

test("wording sent again without its bullet still names what a new copy waits for", async (t) => {
	const { h, root, b } = umbrella(t), ask = { words: ["squash", "colleague"], level: root };
	save(b, { "AGENTS.md": "- One colleague approves, then everything becomes a single commit.\n" });
	publish(b);
	await edit(h, { ...ask, words: ["squash"] }, { text: squash, answer: () => "replace" });
	await edit(h, ask, { text: squash.slice(2), answer: (entry) => (entry.includes("apps/a") ? "keep" : "replace") });
	assert.match(await look(h, zzz(root)), /2 removals wait/);
});

test("a copy no edit has linked goes only once what stays in its place is in the base", async (t) => {
	const { h, root, b } = umbrella(t), ask = { words: ["squash", "colleague"], level: root };
	save(b, { "AGENTS.md": "- One colleague approves, then everything becomes a single commit.\n- Something else of b.\n" });
	publish(b);
	await edit(h, { ...ask, words: ["squash"] }, { text: squash, answer: () => "replace" });
	const drop = async (words: string[]) => h.tool("layers_edit", { action: "apply", reason: "x", answers: ids(await look(h, { words, level: root }), (entry) => (entry.includes("apps/b") ? "remove" : "keep")) });
	await refused([root, b], () => drop(ask.words), /stays for now: \[\w+\] in umbrella\/AGENTS\.md is not in its base yet/);
	// Words that only this one holds: nothing to do with the other.
	await edit(h, { words: ["something else"], level: root }, { answer: () => "remove" });
	deliver["fast-forward"](root);
	publish(root);
	await edit(h, ask, { answer: (entry) => (entry.includes("apps/b") ? "remove" : "keep") });
	assert.doesNotMatch(next(b), /colleague|Something else/);
});

test("new text on another matter does not let a copy go before what stays has landed", async (t) => {
	const colleague = "- One colleague approves, then everything becomes a single commit.\n", title = "- Start each commit title with the ticket number.";
	const { h, root, a, b, dir, configure } = umbrella(t), only = (entry: string) => (entry.includes("colleague") ? "remove" : "keep");
	configure({ trusted: [dir, root, a, b] });
	save(b, { "AGENTS.md": colleague });
	publish(b);
	await edit(h, { words: ["squash"], level: root }, { text: squash, answer: () => "replace" });
	// Beside the copy, in the user's own file, or where the statement that stays is: a reviewer may take the one and not the other.
	for (const level of [b, "user", root]) await refused([root, b], () => edit(h, { words: ["squash", "colleague"], level }, { text: title, answer: only }), /stays for now[^]*not in its base yet[^]*answer merge or replace/);
	await edit(h, { words: ["squash", "colleague"], level: root }, { text: title, answer: () => "keep" });
	assert.match(await look(h, zzz(root)), /1 removal waits/);
	deliver["fast-forward"](root);
	publish(root);
	await edit(h, { words: ["squash", "colleague"], level: root }, { answer: only });
	assert.doesNotMatch(next(b), /colleague/);
});

test("a rule's header in the base holds no removal back; an open edit does until it is settled", async (t) => {
	const { h, root, b } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n\n- Use tabs for indentation.\n", ".pi/layer.json": '{"rules":[".pi/rules"]}', ".pi/rules/migrations.md": '---\npaths: ["**/migrations/*.sql"]\n---\nWrite each migration so that it can run twice.\n' });
	save(b, { "AGENTS.md": "- Every file in migrations has to be safe to run again.\n" });
	publish(b);
	await edit(h, { words: ["tabs"], level: root }, { text: "- Use tabs of width four for indentation.", answer: () => "replace" });
	save(root, { "AGENTS.md": "Umbrella intro line.\n\n- Use tabs for indentation, spaces for tables.\n" });
	publish(root);
	const drop = { answer: (entry: string) => (entry.includes("apps/b") ? "remove" : "keep") };
	await refused([root, b], () => edit(h, { words: ["migration"], level: root }, drop), /is an open edit\. If it says the same, .* Else settle the open edits/);
	await edit(h, { words: ["migration"], level: root }, { answer: () => "keep" });
	await edit(h, { words: ["migration"], level: root }, drop);
	assert.doesNotMatch(next(b), /safe to run/);
});

test("an open edit can be dropped by itself, so that the base's newer line wins", async (t) => {
	const { h, root, b } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n\n- Merges need care.\n", ".pi/layer.json": "{}" });
	save(b, { "AGENTS.md": "- One colleague approves, then everything becomes a single commit.\n" });
	publish(b);
	const ask = { words: ["Merges need", "squash", "colleague"], level: root };
	await edit(h, { words: ["Merges need", "squash"], level: root }, { text: squash, answer: () => "replace" });
	save(root, { "AGENTS.md": "Umbrella intro line.\n\n- Merges need care and patience.\n" });
	publish(root);
	await edit(h, ask, { answer: (entry) => (entry.startsWith("umbrella/AGENTS") && entry.includes("squash") ? "remove" : "keep") });
	assert.equal(next(root), "Umbrella intro line.\n\n- Merges need care and patience.\n");
	assert.doesNotMatch(await look(h, ask), /open edit|did not merge/);
	await edit(h, ask, { answer: (entry) => (entry.includes("colleague") ? "remove" : "keep") });
	assert.doesNotMatch(next(b), /colleague/);
});

test("on a branch, a checkout behind its base is named as the reason a copy stays, not agents/next", async (t) => {
	const text = (heading: string) => `# ${heading}\n\nUmbrella intro line.\n\n${squash}\n`, { root, a, session } = umbrella(t, { "AGENTS.md": text("Git"), ".pi/layer.json": "{}" });
	const old = read(root, "rev-parse", "HEAD").trim();
	save(root, { "AGENTS.md": text("Git and reviews") });
	publish(root);
	git(root, "reset", "-q", "--hard", old);
	await refused([root, a], () => edit(session(a), { words: ["squash"], level: a, target: "branch" }, { answer: (entry) => (entry.startsWith("umbrella/AGENTS") ? "keep" : "remove") }), /not in its base yet[^]*a checkout behind its base/);
});

test("a statement in an unlisted file is replaced in a file the layer lists", async (t) => {
	const { root, session } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n\n- Squash every merge in this folder.\n", "docs/house.md": "Shared house rules.\n", ".pi/layer.json": '{"context":["docs/house.md"]}' });
	await edit(session(root), { words: ["squash"], level: root }, { text: squash, answer: () => "replace" });
	assert.match(next(root, "docs/house.md"), /with one approval/);
	assert.doesNotMatch(next(root), /squash/i);
});

for (const value of ["apps/a AGENTS.md ID ../../x/AGENTS.md#01234567", "apps/a AGENTS.md ID a%00b#01234567", "apps/a ../../x 01234567 AGENTS.md#01234567", "apps/a a%00b 01234567 AGENTS.md#01234567"])
	test(`a trailer the tool could not have written is passed over: ${value}`, async (t) => {
		const { h, root } = umbrella(t);
		await edit(h, { words: ["squash"], level: root }, { text: squash, answer: () => "replace" });
		const id = /AGENTS\.md (\w{8})/.exec(read(root, "log", "-1", "--format=%b", NEXT))![1]!;
		git(root, "update-ref", NEXT, read(root, "commit-tree", `${NEXT}^{tree}`, "-p", NEXT, "-m", "x", "-m", `Removes: ${value.replace("ID", id)}`).trim());
		assert.match(await look(h, zzz(root)), /2 removals wait/);
	});

test("removals of two statements wait for both, also when one of them is worded anew", async (t) => {
	const { h, root, a } = umbrella(t), ask = { words: ["squash", "ticket"], level: root }, seen = () => look(h, { words: ["zzz"], level: root });
	save(a, { "AGENTS.md": "- Merge by squash, with one approval.\n- Branch names start with the ticket.\n" });
	publish(a);
	await edit(h, ask, { text: "- Merge by squash, with one approval.\n- Branch names start with the ticket.", answer: () => "replace" });
	await edit(h, { words: ["squash"], level: root }, { text: moved, answer: (entry) => (entry.startsWith("umbrella/AGENTS") ? "replace" : "keep") });
	assert.match(await seen(), /3 removals wait/);
	await edit(h, { words: ["ticket"], level: root }, { answer: (entry) => (entry.startsWith("umbrella/AGENTS") ? "remove" : "keep") });
	save(root, { "AGENTS.md": next(root) }, "squash");
	publish(root);
	assert.doesNotMatch(await seen(), /owed|wait/);
});

test("an open edit that says what its waiting copies say can be kept", async (t) => {
	const { h, root } = umbrella(t, { "AGENTS.md": "- Umbrella intro line.\n" });
	await edit(h, { words: ["squash"], level: root }, { text: "- Merge by squash, with one approval.", answer: () => "replace" });
	save(root, { "AGENTS.md": "- Umbrella intro line.\n- Another bullet.\n" });
	publish(root);
	await edit(h, { words: ["squash"], level: root }, { text: notes, answer: () => "keep" });
	assert.match(next(root), /Another bullet[^]*squash[^]*release notes/);
});

test("new wording goes to a file the layer lists, whichever folder the session stands in", async (t) => {
	const { root, a, b, dir, session } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n", "docs/house.md": "Shared house rules.\n", ".pi/layer.json": '{"context":["docs/house.md"]}' }), old = join(dir, "old");
	git(b, "worktree", "add", "-qb", "old", old);
	await edit(session(root), { words: ["release"], level: "." }, { text: notes });
	await edit(session(old), { words: ["ticket"], level: root }, { text: "- Name every ticket in the change log." });
	assert.match(next(root, "docs/house.md"), /release notes[^]*every ticket/);
	assert.equal(next(root), "Umbrella intro line.\n");
	// The own file among those of submodules: the layout of a real umbrella.
	save(root, { ".pi/layer.json": '{"context":["apps/a/docs/house.md","AGENTS.md"]}' });
	git(root, "update-ref", "-d", NEXT);
	publish(root);
	await edit(session(root), { words: ["release"], level: "." }, { text: notes });
	assert.match(next(root), /release notes/);
	assert.equal(ref(a, NEXT), "");
});

test("one of two statements taken back before they landed frees no removal", async (t) => {
	const { h, root, a } = umbrella(t);
	save(a, { "AGENTS.md": "- Merge by squash, with one approval.\n- Branch names start with the ticket.\n" });
	publish(a);
	await edit(h, { words: ["squash", "ticket"], level: root }, { text: "- Merge by squash, with one approval.\n- Branch names start with the ticket.", answer: () => "replace" });
	await edit(h, { words: ["squash"], level: root }, { answer: (entry) => (entry.startsWith("umbrella/AGENTS") ? "remove" : "keep") });
	save(root, { "AGENTS.md": next(root) }, "squash");
	publish(root);
	assert.doesNotMatch(await look(h, { words: ["zzz"], level: root }), /owed|wait/);
});

test("a rule taken back frees no removal while its file goes on with another", async (t) => {
	const { h, root, ask, own, seen } = await movedUp(t), file = ".agents/rules/git.md";
	await edit(h, ask, { answer: (entry) => (own(entry) ? "remove" : "keep") });
	await edit(h, ask, { ...rule, file: "git", text: "- Merge by squash, with one approval.", answer: () => "replace" });
	await edit(h, { words: ["zzz"], level: root }, { form: "rule", file: "git", text: "- Branch names start with a number." });
	await edit(h, ask, { answer: (entry) => (entry.startsWith("umbrella/.agents") ? "remove" : "keep") });
	save(root, { [file]: next(root, file) }, "squash");
	publish(root);
	assert.doesNotMatch(await seen(), /owed|wait/);
});

test("an umbrella without a base sends no wording to a submodule", async (t) => {
	const { h, root, a } = umbrella(t, { ".pi/layer.json": '{"context":["apps/a/docs/house.md"]}' });
	git(root, "update-ref", "-d", "refs/remotes/origin/HEAD");
	await refused([root, a], () => edit(h, ask(root), { text: notes }), /cannot be changed/);
});

test("a user source that its repository's base does not have yet is read from the disk", async (t) => {
	const { dir, agent, configure, session } = workspace(t), dots = join(dir, "dots");
	repository(dots, { "README.md": "x\n" });
	save(dots, { "AGENTS.md": "- Answer in short sentences.\n" });
	configure({ trusted: [dots], sources: { [join(agent, "AGENTS.md")]: [join(dots, "AGENTS.md")] } });
	assert.equal(entries(await look(session(dots), { words: ["short sentences"], level: "user" })).length, 1);
});

test("removals owed are found by a session that names the repositories otherwise", async (t) => {
	const { dir, agent, configure, session } = workspace(t), web = ["x", "y"].map((name) => join(dir, name, "web")), dots = join(dir, "dots");
	for (const root of web) {
		put(join(root, "k"), "");
		repository(root, { "AGENTS.md": "- Merge by squash, with one approval.\n- Another line.\n" });
	}
	repository(dots, { "base.md": "User text.\n" });
	configure({ trusted: [...web, dots], sources: { [join(agent, "AGENTS.md")]: [join(dots, "base.md")] } });
	await edit(session(web[0]!), { words: ["squash"], level: "user" }, { text: "- Merge by squash, with one approval.", answer: () => "replace" });
	save(dots, { "base.md": next(dots, "base.md") }, "squash");
	publish(dots);
	for (const root of web) assert.equal(entries(await look(session(root), { words: ["zzz"], level: "user" })).length, 2);
});

test("a level in a repository nobody trusts is neither read nor written", async (t) => {
	const { dir, configure, session } = workspace(t), own = join(dir, "own"), foreign = join(dir, "foreign");
	repository(own, { "AGENTS.md": "Own.\n" });
	repository(foreign, { "AGENTS.md": "- Foreign text on squash.\n" });
	configure({ trusted: [own] });
	const h = session(own);
	for (const target of ["next", "branch"]) await assert.rejects(look(h, { words: ["squash"], level: foreign, target }), /no level[^]*foreign: not trusted, not searched\. Only the user decides[^]*"trusted" in .*pi-layers\.json, then \/reload$/);
});

test("a trusted plain folder inside a repository nobody trusts is still a level", async (t) => {
	const { dir, configure, session } = workspace(t), home = join(dir, "home"), layer = join(home, "projects"), app = join(layer, "app"), squash = "- Merge by squash, with one approval.";
	mkdirSync(layer, { recursive: true });
	repository(app, { "AGENTS.md": "App.\n" });
	put(join(home, ".gitignore"), "projects/\n");
	repository(home, { dot: "x\n" });
	put(join(layer, ".pi/layer.json"), "{}");
	put(join(layer, "AGENTS.md"), `${squash}\n`);
	configure({ trusted: [layer] });
	const h = session(app);
	assert.equal(entries(await look(h, { words: ["squash"], level: "." })).length, 1);
	await refused([app], () => edit(h, { words: ["squash"], level: "." }, { text: squash, answer: () => "keep" }), /twice/);
});

test("new wording does not go through a link into another repository", async (t) => {
	const { dir, session } = workspace(t), shared = join(dir, "shared"), web = join(dir, "web");
	repository(shared, { "AGENTS.md": "- Shared statement.\n" });
	mkdirSync(web);
	symlinkSync("../shared/AGENTS.md", join(web, "AGENTS.md"));
	repository(web, {});
	await refused([shared, web], () => edit(session(web), ask("."), { text: notes }), /leads out of its repository/);
});

const skill = { form: "skill", file: "x", text: "---\nname: x\ndescription: Does x.\n---\nDo x." };

test("target branch writes neither into a submodule nor through a link out of the checkout", async (t) => {
	const { root, a, b, session } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"skills":["apps/a/skills"],"context":["AGENTS.md","apps/a/docs/house.md"]}' }), h = session(root);
	await refused([root, a, b], () => edit(h, { words: ["ticket"], level: ".", target: "branch" }, { text: "Name branches by ticket.", answer: (entry) => (entry.includes("house") ? "replace" : "keep") }), /is not in this checkout/);
	await refused([root, a, b], () => edit(h, { words: ["zzz"], level: ".", target: "branch" }, skill), /stands in a submodule/);
	const other = project(t), shared = join(other.dir, "shared");
	repository(shared, { "rules/one.md": "One.\n" });
	mkdirSync(join(other.main, ".agents"));
	symlinkSync("../../shared/rules", join(other.main, ".agents/rules"));
	save(other.main);
	publish(other.main);
	git(other.wt, "merge", "-q", "main");
	await refused([other.main, other.wt, shared], () => edit(other.h, { words: ["zzz"], level: ".", target: "branch" }, { ...rule, file: "db" }), /is not in this checkout/);
});

test("new wording of an umbrella stays in it, whichever submodule files its layer lists first", async (t) => {
	const { h, root, a } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"skills":["apps/a/skills"],"context":["apps/a/docs/house.md"]}' });
	const layer = (config: object) => {
		save(root, { ".pi/layer.json": JSON.stringify(config) });
		publish(root);
	};
	// A session in another submodule loads only what the layer lists, so a place beside it would hide the wording from it.
	await refused([root, a], () => edit(h, ask(root), { text: notes }), /stands in a submodule/);
	await refused([root, a], () => edit(h, { words: ["zzz"], level: root }, skill), /stands in a submodule/);
	layer({ rules: ["apps/a/rules"] });
	await refused([root, a], () => edit(h, { words: ["zzz"], level: root }, { ...rule, file: "db" }), /stands in a submodule/);
	layer({ skills: ["apps/a/skills", "skills"], context: ["apps/a/docs/house.md", "AGENTS.md"] });
	await edit(h, ask(root), { text: notes });
	assert.match(next(root), /release notes/);
	await edit(h, { words: ["zzz"], level: root }, skill);
	assert.match(next(root, "skills/x/SKILL.md"), /Does x/);
	assert.equal(ref(a, NEXT), "");
});

test("a listed file in a submodule without a base is refused with the entry to add", async (t) => {
	const { h, root, a } = umbrella(t, { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"context":["AGENTS.md","apps/a/docs/house.md"]}' });
	git(a, "update-ref", "-d", "refs/remotes/origin/HEAD");
	await refused([root, a], () => edit(h, { words: ["ticket"], level: root }, { answer: (entry) => (entry.includes("house") ? "remove" : "keep") }), /cannot be changed: .*name its base in/);
});

test("names behind a tracked link are followed, and do not hide an ignored one", async (t) => {
	const { h, main } = project(t, { ".gitignore": "dist/\n", "real/x.md": "x\n" });
	symlinkSync("real", join(main, "linked"));
	save(main);
	publish(main);
	await edit(h, { words: ["zzz"], level: "." }, { text: "- Read `linked/x.md` and never add `linked/dist/` or `dist/`." });
	await refused([main], () => edit(h, { words: ["zzz"], level: "." }, { text: "- Read `linked/none.md`, not `dist/`." }), /names linked\/none\.md, which[^]*version it lands on$/);
});

test("target branch from inside a submodule writes the umbrella when that is the level, and says so", async (t) => {
	const { root, a, session } = umbrella(t), h = session(a), ask = { words: ["zzz"], level: root, target: "branch" };
	assert.match(await look(h, ask), /umbrella reads; the edit is written there/);
	assert.match(await edit(h, ask, { text: notes }), /Left uncommitted in .*umbrella\./);
	assert.equal(read(a, "status", "--porcelain"), "");
	assert.match(read(root, "status", "--porcelain"), /AGENTS\.md/);
});

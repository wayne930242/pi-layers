import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildFixture, buildNestedTree, git, put } from "./fixture.ts";
import { harness, type Harness } from "./harness.ts";

const agents = "AGENTS.md", rules = ".agents/rules/", layer = ".pi/layer.json";
const file = (root: string, name = agents) => ({ path: join(root, name), content: readFileSync(join(root, name), "utf8") });
const commit = (root: string) => {
	git(root, "add", "-A");
	git(root, "commit", "-qm", "instructions");
};
const report = async (h: Harness, command = "layers") => {
	await h.run(command);
	return h.notices.at(-1)!.message;
};
function project(t: TestContext, initial: Record<string, string> = {}, inside = false) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "layers base-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const main = join(dir, "main"), wt = join(inside ? main : dir, "feature"), trustFile = join(dir, "trust.json");
	put(trustFile, JSON.stringify({ trusted: [main] }));
	put(join(main, agents), "ancestor");
	git(main, "init", "-q");
	commit(main);
	put(join(main, agents), "old");
	for (const [name, text] of Object.entries(initial)) put(join(main, name), text);
	commit(main);
	git(main, "worktree", "add", "-qb", "feature", wt);
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	const advance = (text = "latest", ref = "origin/HEAD") => {
		put(join(main, agents), text);
		commit(main);
		git(main, "update-ref", `refs/remotes/${ref}`, "HEAD");
	};
	return { dir, main, wt, trustFile, advance, session: (cwd = wt) => harness(cwd, { trustFile }) };
}

test("old worktree: start to first prompt, stable until compaction", async (t) => {
	const { wt, advance, session } = project(t);
	advance();
	const h = session();
	const prompt = () => h.prompt([file(wt)]);
	const start = performance.now();
	await h.start();
	const started = performance.now();
	const first = await prompt();
	t.diagnostic(`session_start ${(started - start).toFixed(2)}ms, through first prompt ${(performance.now() - start).toFixed(2)}ms`);
	advance("after");
	assert.deepEqual(await prompt(), first);
	await h.fire("session_compact");
	assert.match((await prompt()).systemPrompt, /after/);
	assert.match(first.systemPrompt, /Version of origin\/HEAD at [a-f0-9]{7,}; the copy on disk differs\.\nlatest/);
	assert.doesNotMatch(first.systemPrompt, /old/);
});

for (const kind of ["committed", "dirty", "ignored", "untracked", "restored", "squashed"] as const) {
	test(`${kind} version vs newer base, per rule`, async (t) => {
		const path = rules + "pick.md";
		const { main, wt, advance, session } = project(t, { [rules + "other.md"]: "other-old", ".gitignore": "ignored.md", ...(["ignored", "untracked"].includes(kind) ? {} : { [path]: "old-rule" }) });
		const pick = kind === "ignored" ? rules + "ignored.md" : path;
		const branch = kind === "restored" ? "ancestor" : "mine";
		put(join(wt, kind === "restored" ? agents : pick), branch);
		if (["restored", "committed", "squashed"].includes(kind)) commit(wt);
		if (kind === "squashed") {
			put(join(main, pick), branch);
			advance("landed");
		}
		put(join(main, pick), "base-rule");
		git(main, "add", "-f", pick);
		put(join(main, rules, "other.md"), "other-new");
		advance();
		const h = session();
		await h.start();
		const { systemPrompt } = await h.prompt([file(wt)]);
		assert.match(systemPrompt, kind === "squashed" ? /base-rule/ : new RegExp(branch));
		assert.doesNotMatch(systemPrompt, kind === "squashed" ? /mine/ : kind === "restored" ? /latest/ : /base-rule/);
		assert.match(systemPrompt, /other-new/);
	});
}

test("rename on base does not duplicate a branch rule", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "a.md"]: "original" });
	git(main, "mv", rules + "a.md", rules + "b.md");
	advance();
	put(join(wt, rules, "a.md"), "branch");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /latest/);
	assert.match(systemPrompt, /branch/);
	assert.doesNotMatch(systemPrompt, /original|b\.md/);
});

test("folder order: add, delete, rename and override; /loads uses the last prompt", async (t) => {
	const { main, wt, session } = project(t, { "a/b/AGENTS.md": "removed", "a/b/c/CLAUDE.md": "retained" });
	git(main, "mv", agents, "CLAUDE.md");
	git(main, "rm", "a/b/AGENTS.md");
	put(join(main, "a/AGENTS.MD"), "added");
	put(join(main, "a/b/c/AGENTS.md"), "not used");
	commit(main);
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	const cwd = join(wt, "a/b/c");
	put(join(cwd, "AGENTS.override.md"), "override");
	const h = session(cwd);
	await h.start();
	const { contextFiles } = await h.prompt([file(wt), file(wt, "a/b/AGENTS.md"), file(cwd, "AGENTS.override.md")]);
	assert.deepEqual(contextFiles.map((f) => f.path), ["CLAUDE.md", "a/AGENTS.MD", "a/b/c/AGENTS.override.md"].map((p) => join(wt, p)));
	assert.match(contextFiles[1]!.content, /added/);
	assert.equal(contextFiles[2]!.content, "override");
	h.base = { selectedTools: [], contextFiles: [file(wt)] };
	assert.match(await report(h, "loads"), /a\/AGENTS.MD/);
});

test("base file and folder links, config changes only instruction fields; effective event and path rule", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: '{"name":"local","skills":["skills"]}', "skills/demo": "yes" });
	put(join(main, layer), JSON.stringify({ name: "remote", skills: ["moved"], context: ["note.md"], rules: ["linked"] }));
	put(join(main, "docs/instructions"), "linked text");
	symlinkSync("docs/instructions", join(main, "note.md"));
	symlinkSync("docs/rules", join(main, "linked"));
	put(join(main, "docs/rules/p.md"), "---\npaths: '*.ts'\n---\nfrom path");
	put(join(main, "docs/rules/t.md"), "---\ncondition: test\n---\nstream text");
	advance();
	const h = session();
	await h.start();
	assert.deepEqual((await h.discover())?.skillPaths, [join(wt, "skills")]);
	const result = await h.prompt([file(wt)]);
	assert.match(result.systemPrompt, /Layer local instructions.*\n+[^]*linked text/);
	assert.match(result.append, /first matching file/);
	assert.doesNotMatch(result.append, /p\.md|read tool/);
	assert.match((await h.read("x.ts")).join(), /from path/);
	assert.equal(h.emitted.filter((e) => e.channel === "pi-layers:resolved").length, 2);
	assert.ok((h.query() as { rules: { path: string; text: string }[] }).rules.some((r) => r.path.endsWith("t.md") && r.text.includes("stream text")));
});

test("an enclosing umbrella replaces pi's existing native entry", async (t) => {
	const fx = buildFixture();
	t.after(fx.cleanup);
	const wt = join(fx.umbrella, "worktrees", "service");
	git(fx.submodule, "worktree", "add", "-qb", "inside", wt);
	put(join(fx.umbrella, agents), "umbrella advanced");
	git(fx.umbrella, "commit", "-qam", "instructions");
	git(fx.umbrella, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	git(fx.umbrella, "reset", "--hard", "HEAD^");
	const h = harness(wt, { trustFile: fx.trusted });
	await h.start();
	const result = await h.prompt([file(fx.umbrella), file(wt)]);
	assert.match(result.systemPrompt, /umbrella advanced/);
	assert.doesNotMatch(result.systemPrompt, /Umbrella instructions/);
});

test("base-only layer discovers instructions but not executable resources", async (t) => {
	const { main, wt, advance, session } = project(t);
	put(join(main, layer), JSON.stringify({ name: "remote", context: ["doc"], rules: ["extra"], skills: ["skills"], mcpServers: { skip: { command: "skip" } } }));
	put(join(main, "doc"), "from config");
	put(join(main, "extra/r.md"), "custom instruction");
	advance();
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /from config/);
	assert.match(systemPrompt, /custom instruction/);
	assert.equal(h.mcp.size, 0);
	assert.equal(await h.discover(), undefined);
});

test("an ancestor link of the implicit rules directory is followed", async (t) => {
	const { main, advance, session } = project(t);
	put(join(main, "policies/rules/new.md"), "ancestor link");
	symlinkSync("policies", join(main, ".agents"));
	advance();
	const h = session();
	await h.start();
	assert.match((await h.prompt()).systemPrompt, /ancestor link/);
});

test("directory and file swaps use the selected tree shape", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: "{}", policy: "stale", [rules + "section.md/a.md"]: "obsolete" });
	git(main, "rm", "-r", "policy", rules + "section.md");
	put(join(main, layer), '{"context":["policy/new.md"]}');
	put(join(main, "policy/new.md"), "new context");
	put(join(main, rules, "section.md"), "now a file");
	advance();
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /new context/);
	assert.match(systemPrompt, /now a file/);
	assert.doesNotMatch(systemPrompt, /obsolete/);
});

test("escaping link uses original disk file; base-only aliases do not repeat", async (t) => {
	const { main, wt, session } = project(t, { [layer]: "{}" });
	git(main, "rm", agents);
	put(join(main, "docs/common"), "alias body");
	symlinkSync("docs/link", join(main, agents));
	symlinkSync("../../outside", join(main, "docs/link"));
	for (const name of ["one", "two"]) symlinkSync("docs/common", join(main, name));
	put(join(main, layer), '{"context":["one","two"]}');
	commit(main);
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	const h = session();
	await h.start();
	const result = await h.prompt([file(wt)]);
	assert.equal(result.contextFiles[0]?.content, "old");
	assert.equal(result.systemPrompt.split("alias body").length, 2);
});

test("rename then rewrite keeps a changed source; landing requires matching file type", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "a.md"]: "a", [rules + "type.md"]: "was regular" });
	git(main, "mv", rules + "a.md", rules + "b.md");
	commit(main);
	put(join(main, rules, "b.md"), "rewritten");
	git(main, "rm", rules + "type.md");
	symlinkSync("dest", join(main, rules, "type.md"));
	put(join(main, rules, "dest"), "wrong type");
	advance();
	put(join(wt, rules, "type.md"), "dest");
	put(join(wt, rules, "a.md"), "my rule");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /latest/);
	assert.match(systemPrompt, /my rule/);
	assert.match(systemPrompt, /dest/);
	assert.doesNotMatch(systemPrompt, /wrong type|rewritten/);
});

test("SDK-disabled native context stays absent; disk scanners retain their directories", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: '{"rules":["legacy"]}', "legacy/a.md": "old rule" });
	put(join(main, layer), '{"rules":["modern"]}');
	put(join(main, "modern/b.md"), "new rule");
	advance();
	const h = session();
	await h.start();
	const result = await h.prompt([]);
	assert.doesNotMatch(result.systemPrompt, /AGENTS.md/);
	assert.match(result.systemPrompt, /new rule/);
	assert.ok((h.query() as {ruleDirs: string[]}).ruleDirs.includes(join(wt, "legacy")));
});

test("compaction switches rules only with the next prompt and rereads winning disk files", async (t) => {
	const { main, wt, advance, session } = project(t);
	advance();
	const h = session();
	await h.start();
	const cached = file(wt);
	await h.prompt([cached]);
	put(join(main, rules, "next.md"), "next rule");
	advance("advanced");
	put(join(wt, agents), "edited locally");
	await h.fire("session_compact");
	await report(h);
	h.base = { selectedTools: [] };
	assert.doesNotMatch(await report(h, "loads"), /next.md/);
	const result = await h.prompt([cached]);
	assert.match(result.systemPrompt, /next rule/);
	assert.match(result.systemPrompt, /edited locally/);
});

test("compaction with no new Git read also stages until the next prompt", async (t) => {
	const { wt, session, advance, trustFile } = project(t, { [layer]: "{}", [rules + "a.md"]: "active rule" });
	advance();
	const h = session();
	await h.start();
	const first = await h.prompt([file(wt)]);
	assert.match(first.systemPrompt, /active rule/);
	const count = () => h.emitted.filter((e) => e.channel === "pi-layers:resolved").length;
	const before = count();
	put(trustFile, '{"trusted":[]}');
	await h.fire("session_compact");
	assert.equal(count(), before);
	const next = await h.prompt([file(wt)]);
	assert.equal(count(), before + 1);
	assert.doesNotMatch(next.systemPrompt, /active rule/);
	assert.match(first.systemPrompt, /latest/);
});

test("missing-path warnings describe effective, not stale, files", async (t) => {
	const { main, advance, session } = project(t, { [layer]: '{"context":["arrived.md","absent.md"]}' });
	put(join(main, "arrived.md"), "new file");
	advance();
	const h = session();
	await h.start();
	await h.prompt();
	const warnings = h.notices.map((n) => n.message).join("\n");
	assert.doesNotMatch(warnings, /arrived.md/);
	assert.match(warnings, /absent.md/);
	assert.match(await report(h), /missing: .*absent.md/);
});

test("an override wins the folder even when the layer defaults to AGENTS.md", async (t) => {
	const { wt, advance, session } = project(t, { [layer]: "{}", [rules + "default.md"]: "applies" });
	advance();
	put(join(wt, "AGENTS.override.md"), "local override");
	const h = session();
	await h.start();
	const { contextFiles } = await h.prompt([file(wt, "AGENTS.override.md")]);
	assert.deepEqual(contextFiles.map((f) => f.content), ["local override", "applies"]);
});

test("disabled discovery inserts no context; old pi keeps disk and reports it", async (t) => {
	const { wt, advance, session } = project(t, { [layer]: "{}" });
	advance();
	const h = session();
	await h.start();
	const native = [file(wt)];
	await h.fire("before_agent_start", { systemPrompt: "fixed", systemPromptOptions: { contextFiles: native } });
	assert.deepEqual(native, [file(wt)]);
	assert.match(await report(h), /native context files from disk/);
	process.argv.push("--no-context-files");
	try {
		assert.deepEqual((await h.prompt()).contextFiles, []);
	} finally {
		process.argv.pop();
	}
});

test("inside main checkout: only the inner logical layer and context remain", async (t) => {
	const { main, wt, session } = project(t, { [layer]: "{}", [rules + "a.md"]: "once" }, true);
	const h = session();
	await h.start();
	const result = await h.prompt([file(main), file(wt)]);
	assert.deepEqual(result.contextFiles.map((f) => f.content), ["old", "once"]);
	assert.equal((h.query() as { layers: unknown[] }).layers.length, 1);
});

for (const nested of [false, true]) test(`behind umbrella and submodule each use their logical base (nested=${nested})`, async (t) => {
	const fx = buildFixture();
	t.after(fx.cleanup);
	const tree = nested ? buildNestedTree(fx) : undefined;
	const outer = tree?.umbrella ?? fx.umbrella, inner = tree?.worktreeSubmodule ?? fx.submoduleWorktree;
	const logical = join(outer, "apps/svc");
	for (const [root, label] of [[outer, "umbrella"], [logical, "service"]] as const) {
		put(join(root, agents), `${label} new`);
		commit(root);
		git(root, "update-ref", "refs/remotes/origin/develop", "HEAD");
		if (nested && root === logical) git(inner, "fetch", "-q", root, "HEAD:refs/remotes/origin/develop");
		git(root, "reset", "--hard", "HEAD^");
	}
	put(fx.trusted, JSON.stringify({ trusted: [outer], base: { [outer]: "origin/develop", [logical]: "origin/develop" } }));
	const h = harness(inner, { trustFile: fx.trusted });
	await h.start();
	const { systemPrompt } = await h.prompt([file(inner)]);
	assert.match(systemPrompt, /service new/);
	assert.match(systemPrompt, /umbrella new/);
	assert.match(await report(h), /origin\/develop.*configured/);
});

for (const reason of ["no remote", "no merge base", "timeout"] as const) test(`disk fallback: ${reason}`, async (t) => {
	const { wt, main, trustFile, advance } = project(t);
	if (reason === "no remote") git(main, "update-ref", "-d", "refs/remotes/origin/HEAD");
	if (reason === "no merge base") git(main, "checkout", "--orphan", "separate");
	if (reason !== "no remote") advance();
	const h = harness(wt, { trustFile, ...(reason === "timeout" ? { baseTimeoutMs: 0 } : {}) });
	await h.start();
	for (let i = 0; i < 2; i++) assert.deepEqual((await h.prompt([file(wt)])).contextFiles, [file(wt)]);
	assert.match(await report(h), reason === "no remote" ? /origin\/HEAD.*disk/i : new RegExp(`${reason}.*disk`, "i"));
	if (reason === "timeout") assert.equal(h.notices.filter((n) => n.type === "warning").length, 1);
});

test("no Git outside linked sessions; trusted worktree starts Git with safe options", async (t) => {
	const { main, dir, session, wt, trustFile } = project(t);
	const shim = join(dir, "git"), path = process.env.PATH;
	put(shim, '#!/bin/sh\necho "$@" >> "$0.calls"\nexit 128\n');
	chmodSync(shim, 0o755);
	process.env.PATH = `${dir}:${path}`;
	t.after(() => { process.env.PATH = path; });
	for (const cwd of [main, dir]) {
		const h = session(cwd);
		await h.start();
		await h.prompt();
	}
	put(join(wt, layer), "{}");
	const refused = harness(wt, { trustFile: join(dir, "not-trusted") });
	await refused.start();
	await refused.prompt();
	assert.equal(existsSync(shim + ".calls"), false);
	const h = harness(wt, { trustFile });
	await h.start();
	await h.prompt();
	assert.ok(existsSync(shim + ".calls"), "expected a Git call only in the linked checkout");
	const calls = readFileSync(shim + ".calls", "utf8");
	assert.match(calls, /core.fsmonitor=false/);
	await h.prompt();
	assert.equal(readFileSync(shim + ".calls", "utf8"), calls);
	assert.equal(h.notices.filter((n) => n.type === "warning").length, 1);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildFixture, buildNestedTree, git, put } from "./fixture.ts";
import { harness, type Harness } from "./harness.ts";

const agents = "AGENTS.md", rules = ".agents/rules/", layer = ".pi/layer.json";
const file = (root: string, name = agents) => ({ path: join(root, name), content: readFileSync(join(root, name), "utf8") });
const commit = (root: string) => {
	git(root, "add", "-A");
	git(root, "commit", "-qm", "instructions", "--allow-empty");
};
/** The whole repository stays on disk, and the session is told why. */
const staysOnDisk = (h: Harness, name: string) => assert.match(h.notices.map((n) => n.message).join("\n"), new RegExp(`this branch changed ${name.replaceAll(".", "\\.")}, which the base moved or removed.*; using disk`));
const report = async (h: Harness, command = "layers") => {
	await h.run(command);
	return h.notices.at(-1)!.message;
};
function project(t: TestContext, initial: Record<string, string> = {}, inside = false) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "layers old base-")));
	const sessions: Harness[] = [];
	t.after(async () => {
		// A read still running would write into the folder while it is removed.
		for (const h of sessions) await h.fire("session_shutdown");
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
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
	return { dir, main, wt, trustFile, advance, session: (cwd = wt, promptWaitMs = 30_000) => { const h = harness(cwd, { trustFile, promptWaitMs }); sessions.push(h); return h; } };
}

test("F012 old worktree: start to first prompt, stable until compaction", async (t) => {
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
	assert.doesNotMatch(first.contextFiles[0]!.content, /old/);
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

test("a rule the branch changed and the base renamed: the repository stays on disk", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "a.md"]: "original" });
	git(main, "mv", rules + "a.md", rules + "b.md");
	advance();
	put(join(wt, rules, "a.md"), "branch");
	const h = session();
	await h.start();
	const { contextFiles } = await h.prompt([file(wt)]);
	assert.deepEqual(contextFiles.map((f) => f.content), ["old", "branch"]);
	staysOnDisk(h, rules + "a.md");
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

for (const how of ["renamed and rewritten", "made a link"]) test(`a changed rule the base ${how} stays on disk`, async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "a.md"]: "a" });
	if (how === "made a link") {
		git(main, "rm", rules + "a.md");
		put(join(main, rules, "dest"), "BASE-TEXT");
		symlinkSync("dest", join(main, rules, "a.md"));
	} else {
		git(main, "mv", rules + "a.md", rules + "b.md");
		commit(main);
		put(join(main, rules, "b.md"), "BASE-TEXT");
	}
	advance();
	put(join(wt, rules, "a.md"), "my rule");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /my rule/);
	assert.doesNotMatch(systemPrompt, /BASE-TEXT|latest/);
	staysOnDisk(h, rules + "a.md");
});

test("SDK-disabled native discovery keeps layer context and disk scanners retain their directories", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: '{"rules":["legacy"]}', "legacy/a.md": "old rule" });
	put(join(main, layer), '{"rules":["modern"]}');
	put(join(main, "modern/b.md"), "new rule");
	advance();
	const h = session();
	await h.start();
	const result = await h.prompt([]);
	assert.match(result.systemPrompt, /Layer main instructions[^]*latest/);
	assert.match(result.systemPrompt, /new rule/);
	assert.ok((h.query() as {ruleDirs: string[]}).ruleDirs.includes(join(wt, "legacy")));
});

test("every published rule lies in a published folder, also in one that only the base lists", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: '{"rules":["legacy"]}', "legacy/a.md": "old rule", "app/src/x.ts": "" });
	put(join(main, layer), '{"rules":["modern",".pi/rules"]}');
	put(join(main, "modern/b.md"), "new rule");
	put(join(main, ".pi/rules/c.md"), "listed since");
	put(join(main, "app", layer), '{"rules":["own"]}');
	put(join(main, "app/own/d.md"), "of a new layer");
	advance();
	const h = session(join(wt, "app/src"));
	await h.start();
	await h.prompt([]);
	const { rules: published, ruleDirs } = h.query() as { rules: { path: string }[]; ruleDirs: string[] };
	assert.deepEqual(published.map(({ path }) => path), ["modern/b.md", ".pi/rules/c.md", "app/own/d.md"].map((path) => join(wt, path)));
	for (const { path } of published) assert.ok(ruleDirs.some((dir) => path.startsWith(`${dir}/`)), path);
	// Outermost first, then the folders that only the disk lists.
	assert.deepEqual(ruleDirs, ["modern", ".pi/rules", "app/own", ".agents/rules", "legacy"].map((path) => join(wt, path)));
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

test("disabled discovery inserts no native entry; old pi keeps disk and reports it", async (t) => {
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
		assert.match((await h.prompt()).systemPrompt, /Layer main instructions[^]*latest/);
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

test("F001 disabled discovery keeps layer files and replaces existing entries only", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: '{"context":["docs/x.md"]}', "docs/x.md": "extra", "sub/CLAUDE.md": "drop" });
	git(main, "rm", "sub/CLAUDE.md");
	put(join(main, "sub/deep", agents), "not inserted");
	advance();
	put(join(wt, "sub/deep/file"), "");
	process.argv.push("--no-context-files");
	t.after(() => { process.argv.pop(); });
	const ordinary = session(main);
	const start = performance.now();
	await ordinary.start();
	const prompt = await ordinary.prompt();
	t.diagnostic(`main through first prompt ${(performance.now() - start).toFixed(2)}ms`);
	assert.match(prompt.systemPrompt, /extra/);
	const h = session(join(wt, "sub/deep"));
	await h.start();
	const result = await h.prompt([file(wt), file(wt, "sub/CLAUDE.md")]);
	assert.match(result.systemPrompt, /latest[^]*extra/);
	assert.doesNotMatch(result.systemPrompt, /not inserted|drop/);
});

function wrapGit(t: TestContext, dir: string, script: string) {
	const shim = join(dir, "git"), path = process.env.PATH;
	put(shim, `#!/bin/sh\nexport PATH="\${PATH#*:}"\n${script}\nexec git "$@"\n`);
	chmodSync(shim, 0o755);
	process.env.PATH = `${dir}:${path}`;
	t.after(() => { process.env.PATH = path; });
	return shim;
}

for (const id of ["F002", "F011"]) test(`${id} safe Git through diff, log and batch reads`, async (t) => {
	const { dir, main, wt, session, advance } = project(t, { [rules + "x.md"]: "original" });
	put(join(wt, rules, "x.md"), "mine");
	advance();
	// A signature header is enough for Git to request verification. No key or signer needed.
	const commitText = execFileSync("git", ["cat-file", "commit", "HEAD"], { cwd: main, encoding: "utf8" });
	const input = commitText.replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n fixture\n -----END PGP SIGNATURE-----\n\n");
	const signed = execFileSync("git", ["hash-object", "-w", "-t", "commit", "--stdin"], { cwd: main, input, encoding: "utf8" }).trim();
	git(main, "update-ref", "refs/remotes/origin/HEAD", signed);
	const helper = join(dir, "helper");
	put(helper, '#!/bin/sh\ntouch "$0.called"\nexit 1\n');
	chmodSync(helper, 0o755);
	git(main, "config", "log.showSignature", "true");
	git(main, "config", "gpg.program", helper);
	const shim = wrapGit(t, dir, 'echo "$GIT_NO_LAZY_FETCH $@" >> "$0.calls"');
	const h = session();
	await h.start();
	assert.match((await h.prompt([file(wt)])).systemPrompt, /latest[^]*mine/);
	if (id === "F002") assert.equal(existsSync(helper + ".called"), false);
	const calls = readFileSync(shim + ".calls", "utf8").trim().split("\n");
	for (const cmd of ["diff-tree", "log", "cat-file"]) assert.ok(calls.some((line) => line.includes(` ${cmd} `)));
	for (const line of calls) {
		if (id === "F011") {
			assert.match(line, /^1 /);
			assert.doesNotMatch(line, /--no-lazy-fetch/);
		} else {
			for (const option of ["--no-pager", "core.fsmonitor=false", "core.hooksPath=", "log.showSignature=false"]) assert.ok(line.includes(option), line);
			if (/ (diff-tree|log) /.test(line)) assert.match(line, /--no-ext-diff --no-textconv/);
		}
	}
});

for (const late of [false, true]) test(`F003 slow git: prompt ${late ? "times out then recovers" : "after background read"}`, async (t) => {
	const { dir, wt, session, advance } = project(t);
	advance();
	const shim = wrapGit(t, dir, 'case " $* " in *" rev-parse "*) echo $$ > "$0.pid"; sleep 1.4;; esac');
	const h = session(wt, late ? 1000 : 30_000);
	await h.start();
	if (late) {
		const start = performance.now();
		assert.equal((await h.prompt([file(wt)])).contextFiles[0]!.content, "old");
		assert.ok(performance.now() - start < 1300);
		assert.equal(h.notices.filter((n) => n.type === "warning").length, 1);
	} else await delay(1100);
	if (late) await report(h);
	assert.match((await h.prompt([file(wt)])).systemPrompt, /latest/);
	await assertGone(shim);
});

const until = async (done: () => boolean) => { for (let i = 0; i < 250 && !done(); i++) await delay(20); };
const pidOf = (shim: string) => existsSync(shim + ".pid") ? Number(readFileSync(shim + ".pid", "utf8")) : 0;
async function assertGone(shim: string) {
	const pid = pidOf(shim), gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
	assert.ok(pid > 0, "the fake git ran");
	await until(gone);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}
for (const reason of ["shutdown", "replacement", "guard"]) test(`F010 hung git ends on ${reason}`, async (t) => {
	const { dir, session } = project(t);
	const shim = wrapGit(t, dir, 'if [ ! -f "$0.pid" ]; then echo $$ > "$0.pid"; exec sleep 20; fi');
	const h = session();
	const start = performance.now();
	await h.start();
	await until(() => pidOf(shim) > 0); // a busy computer starts it late
	if (reason === "guard") {
		await h.prompt();
		assert.match(await report(h), /timeout; using disk until compaction/);
		assert.ok(performance.now() - start >= 9000);
		assert.match(h.notices[0]!.message, /timeout/);
	} else await h.fire(reason === "shutdown" ? "session_shutdown" : "session_compact");
	await assertGone(shim);
});

test("F004 inner base-only layer wins over different main text", async (t) => {
	const { main, wt, session } = project(t, {}, true);
	put(join(main, layer), "{}");
	put(join(main, rules, "x.md"), "outer stale");
	put(join(main, "skills/demo"), "outer");
	git(main, "add", layer, rules);
	git(main, "commit", "-qm", "layer");
	put(join(main, rules, "x.md"), "inner newest");
	git(main, "commit", "-qam", "new");
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	git(main, "reset", "--hard", "HEAD^");
	put(join(main, layer), '{"skills":["skills"],"mcpServers":{"outer":{"command":"outer"}}}');
	const h = session();
	await h.start();
	const result = await h.prompt([file(main), file(wt)]);
	assert.equal(h.mcp.size, 0);
	assert.equal(await h.discover(), undefined);
	assert.match(result.systemPrompt, /inner newest/);
	assert.doesNotMatch(result.systemPrompt, /outer stale/);
	assert.equal((h.query() as { layers: unknown[] }).layers.length, 1);
});

for (const linked of [false, true]) test(`F005 discard parent checkout folders (linked=${linked})`, async (t) => {
	const { main, wt, session } = project(t);
	const outer = linked ? wt : main, inner = join(outer, "apps/inner");
	git(main, "worktree", "add", "-qb", "inner", inner);
	put(join(outer, agents), "outer");
	put(join(outer, "apps", agents), "middle");
	const h = session(inner);
	await h.start();
	assert.deepEqual((await h.prompt([file(outer), file(outer, "apps/AGENTS.md"), file(inner)])).contextFiles, [file(inner)]);
});

test("F005 distinct enclosing layer still reads its base", async (t) => {
	const { main, advance, session } = project(t, { "apps/.pi/layer.json": "{}", "apps/AGENTS.md": "stale" });
	put(join(main, "apps", agents), "current enclosing");
	advance();
	git(main, "reset", "--hard", "HEAD^");
	const inner = join(main, "apps/inner");
	git(main, "worktree", "add", "-qb", "inner", inner);
	const h = session(inner);
	await h.start();
	const result = await h.prompt([file(main, "apps/AGENTS.md"), file(inner)]);
	assert.match(result.systemPrompt, /Layer apps instructions[^]*current enclosing/);
	assert.doesNotMatch(result.systemPrompt, /stale/);
});

test("F006 explicit native siblings both load", async (t) => {
	const { wt, session } = project(t, { [layer]: '{"context":["AGENTS.md","CLAUDE.md"]}', "CLAUDE.md": "sibling" });
	const h = session();
	await h.start();
	assert.match((await h.prompt([file(wt)])).systemPrompt, /sibling/);
	assert.deepEqual(h.notices, []);
});

test("F007 files the branch changed load, not their successors, also when the base no longer lists their paths", async (t) => {
	const { wt, main, advance, session } = project(t, { [layer]: '{"context":["docs/a"],"rules":["policy/a"]}', "docs/a": "document", "policy/a/x.md": "policy body" });
	for (const path of ["docs", "policy"]) git(main, "mv", `${path}/a`, `${path}/b`);
	put(join(main, layer), '{"context":["docs/b"],"rules":["policy/b"]}');
	advance();
	for (const path of ["docs/a", "policy/a/x.md"]) put(join(wt, path), `branch ${path}`);
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /branch docs\/a[^]*branch policy\/a\/x\.md/);
	assert.doesNotMatch(systemPrompt, /document|policy body/);
});

test("F007 a linked rule folder: the changed rule loads without its successor", async (t) => {
	const { wt, main, advance, session } = project(t, { [layer]: '{"context":["docs/a","docs/b"],"rules":["policy"]}', "docs/a": "original doc", "docs/rules/a.md": "original rule" });
	for (const root of [main, wt]) symlinkSync("docs/rules", join(root, "policy"));
	git(main, "mv", "docs/a", "docs/b");
	git(main, "mv", "docs/rules/a.md", "docs/rules/b.md");
	advance();
	put(join(wt, "docs/a"), "own doc");
	put(join(wt, "docs/rules/a.md"), "own rule");
	const h = session();
	await h.start();
	const result = await h.prompt([file(wt)]);
	assert.match(result.systemPrompt, /own doc[^]*own rule/);
	assert.doesNotMatch(result.systemPrompt, /original doc|original rule/);
});

test("F008 forced prompt keeps updated provider options", async (t) => {
	const { wt, advance, session } = project(t);
	advance();
	const h = session(), native = [file(wt)];
	await h.start();
	await h.fire("before_agent_start", { systemPrompt: "fixed", systemPromptOptions: { contextFiles: native, forceSystemPrompt: "fixed" } });
	assert.match(native[0]!.content, /latest/);
});

test("F009 exported Git repository variables cannot divert a read", async (t) => {
	const { wt, session, advance } = project(t);
	const other = project(t);
	advance();
	other.advance("foreign");
	const previous = process.env.GIT_DIR;
	process.env.GIT_DIR = join(other.main, ".git");
	t.after(() => { if (previous) process.env.GIT_DIR = previous; else delete process.env.GIT_DIR; });
	const h = session();
	await h.start();
	assert.match((await h.prompt([file(wt)])).systemPrompt, /latest/);
});

test("F013 untrusted project explains skipped Git", async (t) => {
	const { wt, dir, trustFile } = project(t);
	const shim = wrapGit(t, dir, 'touch "$0.called"');
	const h = harness(wt, { trustFile }, false);
	await h.start();
	await h.prompt();
	assert.equal(existsSync(shim + ".called"), false);
	assert.match(await report(h), /base.*not trusted/);
});

test("F014 invalid umbrella config falls back locally; configured develop beats origin HEAD", async (t) => {
	const fx = buildFixture();
	t.after(fx.cleanup);
	for (const root of [fx.umbrella, fx.submodule]) {
		git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
		git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
		put(join(root, agents), "develop text");
		if (root === fx.umbrella) put(join(root, layer), "{");
		commit(root);
		git(root, "branch", "develop");
		git(root, "reset", "--hard", "HEAD^");
	}
	put(fx.trusted, JSON.stringify({ trusted: [fx.umbrella], base: { [fx.umbrella]: "develop", [fx.submodule]: "develop" } }));
	const h = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
	await h.start();
	assert.match((await h.prompt([file(fx.submoduleWorktree)])).systemPrompt, /develop text[^]*Umbrella instructions/);
	assert.match(await report(h), /layer.json.*invalid JSON/);
});

test("F016 inline provenance leaves event frontmatter intact", async (t) => {
	const { main, session, advance } = project(t);
	const text = "---\nlabel: demo\n---\ninline body";
	put(join(main, rules, "x.md"), text);
	advance();
	const h = session();
	await h.start();
	assert.match((await h.prompt()).systemPrompt, /the copy on disk differs\.\ninline body/);
	assert.equal((h.query() as { rules: { text: string }[] }).rules[0]!.text, text);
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

test("LR-F001 a merge in the base runs no merge driver", async (t) => {
	const { dir, main, wt, session } = project(t, { ".gitattributes": "*.md merge=evil\n", [rules + "x.md"]: "original" });
	const edit = (text: string) => { put(join(main, rules, "x.md"), text); git(main, "add", "-A"); git(main, "commit", "-qm", text); };
	git(main, "checkout", "-qb", "side");
	edit("side");
	git(main, "checkout", "-q", "main");
	edit("main");
	git(main, "merge", "-q", "-s", "ours", "--no-commit", "side");
	edit("resolved");
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	const helper = join(dir, "helper");
	put(helper, '#!/bin/sh\ntouch "$0.called"\nexit 1\n');
	chmodSync(helper, 0o755);
	git(main, "config", "log.diffMerges", "remerge");
	git(main, "config", "merge.evil.driver", `'${helper}'`);
	put(join(wt, rules, "x.md"), "mine");
	const h = session();
	await h.start();
	assert.match((await h.prompt([file(wt)])).systemPrompt, /mine/);
	assert.equal(existsSync(helper + ".called"), false);
});

for (const how of ["renamed", "renamed with a link", "moved"] as const) test(`LR-F002 the branch's context file loads without its ${how} successor`, async (t) => {
	const [from, to] = how === "moved" ? [agents, "docs/agents.md"] : ["CLAUDE.md", agents];
	const { main, wt, session } = project(t, { [layer]: '{"context":["AGENTS.md"]}', [agents]: "BASE-TEXT" });
	const land = (ref: string) => { commit(main); git(main, "update-ref", ref, "HEAD"); };
	if (how !== "moved") {
		git(main, "mv", agents, "CLAUDE.md");
		land("refs/heads/start");
		git(wt, "reset", "-q", "--hard", "start");
	}
	put(join(main, "docs/keep"), "");
	git(main, "mv", from, to);
	if (how === "renamed with a link") symlinkSync(agents, join(main, "CLAUDE.md"));
	if (how === "moved") put(join(main, layer), '{"context":["docs/agents.md"]}');
	land("refs/remotes/origin/HEAD");
	put(join(wt, from), "BRANCH-OWN");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt, from)]);
	assert.match(systemPrompt, /BRANCH-OWN/);
	assert.doesNotMatch(systemPrompt, /BASE-TEXT/);
});

test("LR-F003 a rule the branch moved and the base renamed: the repository stays on disk", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "a.md"]: "rule a" });
	git(main, "mv", rules + "a.md", rules + "b.md");
	advance();
	git(wt, "mv", rules + "a.md", rules + "c.md");
	put(join(wt, rules, "c.md"), "branch rule");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /branch rule/);
	assert.doesNotMatch(systemPrompt, /rule a|latest/);
	staysOnDisk(h, rules + "a.md");
});

type Edit = (put: (name: string, text: string) => void, mv: (from: string, to: string) => void, root: string) => void;
const link = (target: string, name: string): Edit => (_, __, root) => { rmSync(join(root, name), { force: true }); mkdirSync(dirname(join(root, name)), { recursive: true }); symlinkSync(target, join(root, name)); };
const both = (...edits: Edit[]): Edit => (...args) => edits.forEach((edit) => edit(...args));
const move = (from: string, to: string, text: string): Edit => (put, mv) => { mv(from, to); put(to, text); };
const write = (name: string, text: string): Edit => (put) => put(name, text);
const linked = (target: string, name: string) => both(write(target, "SHARED"), link(name.includes("/") ? `../../${target}` : target, name));
const list = (...dirs: string[]) => write(layer, JSON.stringify({ rules: dirs }));
const moveFolder = both(move("policy/a/x.md", "policy/b/x.md", "BASE"), list("policy/b"));
const policy = both(write("policy/a/x.md", "SHARED"), list("policy/a"));
/** What both start from, what each side does, the file the notice names, and whether the base stopped loading it. */
const splits: [string, Edit, Edit, Edit, string, boolean?][] = [
	["a new rule in a folder the base moved", policy, moveFolder, write("policy/a/n.md", "BRANCH"), "policy/a/n.md", true],
	["a rule renamed in a folder the base moved", policy, moveFolder, move("policy/a/x.md", "policy/a/y.md", "BRANCH"), "policy/a/x.md"],
	["a rule in a folder the base no longer lists", policy, list(), write("policy/a/x.md", "BRANCH"), "policy/a/x.md", true],
	["the target of a rule's link the base points elsewhere", linked("docs/a.md", rules + "a.md"), both(write("docs/b.md", "BASE"), link("../../docs/b.md", rules + "a.md")), write("docs/a.md", "BRANCH"), "docs/a.md", true],
	["the target of a rule's link the base made a file", linked("docs/a.md", rules + "a.md"), (put, mv, root) => { rmSync(join(root, rules, "a.md")); mv("docs/a.md", rules + "a.md"); put(rules + "a.md", "BASE"); }, write("docs/a.md", "BRANCH"), "docs/a.md"],
	["the target of a linked context file", linked("docs/a.md", "CLAUDE.md"), both(move("docs/a.md", "docs/b.md", "BASE"), link("docs/b.md", "CLAUDE.md")), write("docs/a.md", "BRANCH"), "docs/a.md"],
	["the target of a context link the base points elsewhere", linked("docs/a.md", "CLAUDE.md"), both(write("docs/b.md", "BASE"), link("docs/b.md", "CLAUDE.md")), write("docs/a.md", "BRANCH"), "docs/a.md", true],
	["a rule in a linked folder inside a rule folder", both(write("shared/a.md", "SHARED"), link("../../shared", rules + "sub")), move("shared/a.md", "shared/b.md", "BASE"), write("shared/a.md", "BRANCH"), "shared/a.md"],
	["a rule both moved, the base leaving a link", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "BASE"), link("b.md", rules + "a.md")), move(rules + "a.md", rules + "c.md", "BRANCH"), rules + "a.md"],
	["a rule merged into another", both(write(rules + "a.md", "SHARED"), write(rules + "c.md", "other")), move(rules + "a.md", rules + "b.md", "BASE"), move(rules + "a.md", rules + "c.md", "BRANCH"), rules + "a.md"],
	["a rule merged into the context file", write(rules + "a.md", "SHARED"), move(rules + "a.md", rules + "b.md", "BASE"), move(rules + "a.md", agents, "BRANCH"), rules + "a.md"],
];
const editing = (root: string, edit: Edit) => edit((name, text) => put(join(root, name), text), (from, to) => { mkdirSync(dirname(join(root, to)), { recursive: true }); git(root, "mv", "-f", from, to); }, root);
for (const [what, start, base, branch, name, unlisted] of splits) test(`C4 the branch's version loads alone: ${what}`, async (t) => {
	const { main, wt, session } = project(t);
	if (what.includes("context link") || what.includes("linked context")) git(main, "rm", "-q", agents);
	editing(main, start);
	commit(main);
	git(main, "update-ref", "refs/heads/start", "HEAD");
	git(wt, "reset", "-q", "--hard", "start");
	editing(main, base);
	commit(main);
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	editing(wt, branch);
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt, existsSync(join(wt, agents)) ? agents : "CLAUDE.md")]);
	assert.match(systemPrompt, /BRANCH/);
	assert.doesNotMatch(systemPrompt, /BASE/);
	assert.match(h.notices.map((n) => n.message).join("\n"), new RegExp(`this branch changed ${name.replaceAll(".", "\\.")}, which the base ${unlisted ? "no longer loads" : "moved or removed"} .*; using disk`));
});

const remove = (name: string): Edit => (_, __, root) => rmSync(join(root, name), { recursive: true, force: true });
/** A link with this exact target. */
const to = (target: string, name: string): Edit => (_, __, root) => { rmSync(join(root, name), { recursive: true, force: true }); mkdirSync(dirname(join(root, name)), { recursive: true }); symlinkSync(target, join(root, name)); };
const outside: Edit = (_, __, root) => put(join(dirname(root), "outside.md"), "BRANCH");
const away = (name: string) => both(outside, to("../../../outside.md", name));
const config = (value: object) => write(layer, JSON.stringify(value));
const nested: Edit = (_, __, root) => { put(join(root, "shared/z.txt"), "z"); git(join(root, "shared"), "init", "-q"); commit(join(root, "shared")); };
const linkedFolder = both(write("docs/r1/x.md", "SHARED"), to("../docs/r1", ".agents/rules"));
const guide = both(write("docs/a.md", "SHARED"), to("docs", "guide"), config({ context: ["AGENTS.md", "guide/a.md"] }));
const nothing: Edit = () => undefined;
const step: Edit = (_, __, root) => commit(root);
const claude = move(agents, "CLAUDE.md", "SHARED");
const asLink = both(move(rules + "a.md", "docs/a.md", "LANDED"), to("../../docs/a.md", rules + "a.md"));
/** A branch older than the last edit of a file: its merge lists the fork's own version of that file once more. */
const topic: Edit = (_, __, root) => { put(join(root, "docs/g.md"), "SHARED-0"); commit(root); git(root, "branch", "topic"); put(join(root, "docs/g.md"), "SHARED-1"); };
const mergeTopic: Edit = (_, __, root) => { git(root, "checkout", "-q", "topic"); put(join(root, "other.txt"), "t"); commit(root); git(root, "checkout", "-q", "main"); git(root, "merge", "-q", "--no-ff", "-m", "m", "topic"); };
const unlisted = config({ context: ["AGENTS.md"] });
const listedNote = both(write("note.md", "SHARED"), config({ context: ["AGENTS.md", "note.md"] }));
const chain = both(write("docs/a.md", "SHARED"), write("docs/b.md", "BASE"), to("../docs/a.md", "links/a.md"));
/** What both start from, what each side does, every text that loads, and what the notice says of which file. */
const outcomes: [string, Edit, Edit, Edit, string, string?][] = [
	["a rule's link the base made a file, its target kept", linked("docs/a.md", rules + "a.md"), both(remove(rules + "a.md"), write(rules + "a.md", "BASE")), write("docs/a.md", "BRANCH"), "BRANCH old", "docs/a.md, which the base no longer loads"],
	["a layer's linked context file the base made a file, its target kept", both(write("docs/a.md", "SHARED"), to("docs/a.md", "note.md"), config({ context: ["note.md"] })), both(remove("note.md"), write("note.md", "BASE")), write("docs/a.md", "BRANCH"), "BRANCH old", "docs/a.md, which the base no longer loads"],
	["a rule added where the base links the folder elsewhere", both(write(rules + "a.md", "SHARED-a"), write("policy/a.md", "BASE-a"), write("policy/n.md", "BASE-n")), both(remove(".agents/rules"), to("../policy", ".agents/rules")), write(rules + "n.md", "BRANCH-n"), "BASE-a BRANCH-n old"],
	["a listed sibling the base no longer lists", both(write("CLAUDE.md", "SHARED"), config({ context: ["AGENTS.md", "CLAUDE.md"] })), config({ context: ["AGENTS.md"] }), write("CLAUDE.md", "BRANCH"), "BRANCH old", "CLAUDE.md, which the base no longer loads"],
	["a rule the branch linked out of the repository", write(rules + "a.md", "SHARED"), move(rules + "a.md", rules + "b.md", "BASE"), away(rules + "a.md"), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["a rule the branch replaced by a link out of the repository", write(rules + "a.md", "SHARED"), move(rules + "a.md", rules + "b.md", "BASE"), both(remove(rules + "a.md"), away(rules + "c.md")), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["a rule both moved, both leaving a link", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "BASE"), to("b.md", rules + "a.md")), both(move(rules + "a.md", rules + "c.md", "BRANCH"), to("c.md", rules + "a.md")), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["a context file both moved to a rule, both leaving a link", both(write("note.md", "SHARED"), config({ context: ["note.md"] })), both(move("note.md", rules + "b.md", "BASE"), to(".agents/rules/b.md", "note.md")), both(move("note.md", rules + "c.md", "BRANCH"), to(".agents/rules/c.md", "note.md")), "BRANCH old", "note.md, which the base moved or removed"],
	["a linked rule folder both pointed elsewhere", linkedFolder, both(remove(".agents/rules"), to("docs/r1", "policy"), write("docs/r1/x.md", "BASE"), config({ rules: ["policy"] })), both(write("docs/r2/x.md", "BRANCH"), to("../docs/r2", ".agents/rules")), "BRANCH old", "docs/r1/x.md, which the base no longer loads"],
	["a rule moved away from where the base puts a submodule", both(write("shared/a.md", "SHARED"), config({ rules: ["shared"] })), both(move("shared/a.md", rules + "b.md", "BASE"), nested), write("shared/a.md", "BRANCH"), "BRANCH old", "shared/a.md, which the base moved or removed"],
	["a linked rule folder the base made a real one", linkedFolder, both(remove(".agents/rules"), move("docs/r1/x.md", rules + "x.md", "BASE")), nothing, "BASE old"],
	["the same, the old folder kept", linkedFolder, both(remove(".agents/rules"), write(rules + "x.md", "BASE")), nothing, "BASE old"],
	["a context file in a linked folder the base no longer lists", guide, both(config({ context: ["AGENTS.md"] }), write(agents, "BASE")), nothing, "BASE"],
	["a linked layer.json whose target the branch changed", both(write("conf/layer.json", '{"rules":["policy"]}'), to("../conf/layer.json", layer), write("policy/k.md", "SHARED"), write("skills/s", "")), write("policy/k.md", "BASE"), write("conf/layer.json", '{"rules":["policy"],"skills":["skills"]}'), "BASE old"],
	["a linked rule added in a linked rule folder", both(write("shared/k.md", "SHARED"), write("docs/n.md", "SHARED-n"), to("../shared", ".agents/rules")), write("shared/k.md", "BASE"), to("../docs/n.md", "shared/n.md"), "BASE SHARED-n old"],
	["an unrelated rule both deleted", both(guide, write(rules + "z.md", "zed"), write(rules + "k.md", "SHARED-k")), both(remove(rules + "z.md"), write(rules + "k.md", "BASE-k")), remove(rules + "z.md"), "BASE-k SHARED old"],
	["another field of layer.json, the base moved the folder", both(policy, write("skills/s", "")), moveFolder, config({ rules: ["policy/a"], skills: ["skills"] }), "BASE old"],
	["another field of layer.json, the base listed one more folder", both(policy, write("skills/s", "")), both(write("policy/b/y.md", "BASE"), list("policy/a", "policy/b")), config({ rules: ["policy/a"], skills: ["skills"] }), "BASE SHARED old"],
	["both listed one more folder", both(policy, write("policy/c/z.md", "SHARED-c")), both(write("policy/b/y.md", "BASE"), list("policy/a", "policy/b")), list("policy/a", "policy/c"), "BASE SHARED SHARED-c old"],
	["a folder the branch no longer lists, the base listed one more", policy, both(write("policy/b/y.md", "BASE"), list("policy/a", "policy/b")), list(), "BASE old"],
	["a file the base lists only now", write("policy/a/x.md", "SHARED"), list("policy/a"), write("policy/a/x.md", "BRANCH"), "BRANCH old"],
	["a file the branch lists only now", write("policy/a/x.md", "SHARED"), write("policy/a/x.md", "BASE"), list("policy/a"), "BASE old"],
	["a context file the branch made a link to one the base improved", both(write("note.md", "SHARED"), config({ context: ["AGENTS.md", "note.md"] })), write(agents, "BASE"), to(agents, "note.md"), "BASE"],
	["rules below a linked parent folder", both(write(".claude/rules/a.md", "SHARED-a"), write(".claude/rules/k.md", "SHARED-k"), to(".claude", ".agents")), write(".claude/rules/k.md", "BASE-k"), write(".claude/rules/a.md", "BRANCH-a"), "BASE-k BRANCH-a old"],
	["folder links in a circle", both(write(rules + "a.md", "SHARED-a"), write(rules + "k.md", "SHARED-k"), to("..", rules + "loop"), to("loop", rules + "me")), write(rules + "k.md", "BASE-k"), write(rules + "a.md", "BRANCH-a"), "BASE-k BRANCH-a old"],
	["a folder listed for a file the branch took from the base", write("policy/x.md", "SHARED"), write("policy/x.md", "BASE"), both(write("policy/x.md", "BASE"), config({ rules: ["policy"] })), "BASE old"],
	["a listed file of the base's that the fork lacks", nothing, write("docs/new.md", "BASE"), both(write("docs/new.md", "BASE"), config({ context: ["AGENTS.md", "docs/new.md"] })), "BASE old"],
	["a file the branch lists, the base merged an older topic", topic, mergeTopic, config({ context: ["AGENTS.md", "docs/g.md"] }), "SHARED-1 old"],
	["a file the branch links, the base merged an older topic", topic, mergeTopic, to("../../docs/g.md", rules + "g.md"), "SHARED-1 old"],
	["a file of the base's the branch links as a rule", write("docs/g.md", "SHARED"), write("docs/g.md", "BASE"), both(write("docs/g.md", "BASE"), to("../../docs/g.md", rules + "g.md")), "BASE old"],
	["an override added, the base moved the folder's file to a rule", write(agents, "SHARED"), move(agents, rules + "g.md", "BASE"), write("AGENTS.override.md", "BRANCH"), "BRANCH", "AGENTS.md, which the base moved or removed"],
	["an override added, the base moved the folder's file and wrote another", claude, both(move("CLAUDE.md", rules + "g.md", "BASE"), write(agents, "BASE-slim")), write("AGENTS.override.md", "BRANCH"), "BRANCH", "CLAUDE.md, which the base moved or removed"],
	["a context file renamed leaving a link, the base moved it to a rule", claude, move("CLAUDE.md", rules + "g.md", "BASE"), both(move("CLAUDE.md", agents, "BRANCH"), to(agents, "CLAUDE.md")), "BRANCH", "CLAUDE.md, which the base moved or removed"],
	["an edited file the base moved, its name in use again", write(agents, "SHARED"), both(move(agents, rules + "g.md", "SHARED"), write(agents, "BASE-slim")), write(agents, "BRANCH"), "BRANCH", "AGENTS.md, which the base moved or removed"],
	["an edited rule the base moved and rewrote, its name in use again later", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "BASE"), step, write(rules + "a.md", "BASE-new")), write(rules + "a.md", "BRANCH"), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["an override that landed, folded back by the base", write(agents, "SHARED"), both(write("AGENTS.override.md", "LANDED"), step, remove("AGENTS.override.md"), write(agents, "BASE")), both(write("AGENTS.override.md", "LANDED"), step), "BASE"],
	["a linked rule that landed, its target moved on by the base", write(rules + "a.md", "SHARED"), both(asLink, step, move("docs/a.md", "docs/b.md", "BASE"), to("../../docs/b.md", rules + "a.md")), both(asLink, step), "BASE old"],
	["a rename that landed, moved on by the base", claude, both(move("CLAUDE.md", agents, "LANDED"), step, move(agents, rules + "g.md", "BASE")), both(move("CLAUDE.md", agents, "LANDED"), step), "BASE"],
	["an override the branch removed after taking the base's text of the file below it", both(write("AGENTS.override.md", "SHARED-over"), write(agents, "SHARED")), write(agents, "BASE"), both(remove("AGENTS.override.md"), write(agents, "BASE")), "BASE"],
	["a folder the branch lists, the base added a file to it", write("policy/x.md", "SHARED"), write("policy/y.md", "BASE"), config({ rules: ["policy"] }), "BASE SHARED old"],
	["a folder the base lists, the branch added a file to it", write("policy/x.md", "SHARED"), config({ rules: ["policy"] }), write("policy/n.md", "BRANCH"), "BRANCH SHARED old"],
	["an edited rule, the base lists the parent folder", policy, config({ rules: ["policy"] }), write("policy/a/x.md", "BRANCH"), "BRANCH old"],
	["an edited rule in a folder the branch no longer lists", both(write("policy/x.md", "SHARED"), config({ rules: ["policy"] })), write(agents, "BASE"), both(write("policy/x.md", "BRANCH"), config({ rules: [] })), "BASE"],
	["a plan that landed and went, beside a listed document", guide, both(write("docs/plan.md", "x"), step, remove("docs/plan.md"), step), both(write("docs/plan.md", "x"), step, remove("docs/plan.md"), step, write(rules + "n.md", "BRANCH")), "BRANCH SHARED old"],
	["a listed file the branch kept unlisted and wrote anew, the base moved it", listedNote, both(remove("note.md"), unlisted, write(rules + "b.md", "BASE")), both(unlisted, write(rules + "c.md", "BRANCH")), "BRANCH old", "note.md, which the base moved or removed"],
	["a listed file the base kept unlisted and wrote anew, the branch moved it", listedNote, both(unlisted, write(rules + "b.md", "BASE")), both(remove("note.md"), unlisted, write(rules + "c.md", "BRANCH")), "BRANCH old", "note.md, which the base no longer loads"],
	["a listed file both kept unlisted and wrote anew", listedNote, both(unlisted, write(rules + "b.md", "BASE")), both(unlisted, write(rules + "c.md", "BRANCH")), "BRANCH old", "note.md, which the base no longer loads"],
	["a rule in a folder the branch no longer lists, moved by the base", both(write("policy/x.md", "SHARED"), config({ rules: ["policy"] })), both(move("policy/x.md", rules + "b.md", "BASE"), config({ rules: [] })), both(config({ rules: [] }), write(rules + "c.md", "BRANCH")), "BRANCH old", "policy/x.md, which the base moved or removed"],
	["a rule both moved, its name in use again", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "SHARED"), write(rules + "a.md", "BASE-new")), move(rules + "a.md", rules + "c.md", "BRANCH"), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["a rule both moved, its name in use again later", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "BASE"), step, write(rules + "a.md", "BASE-new")), move(rules + "a.md", rules + "c.md", "BRANCH"), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["an edited rule the base moved over another, its name in use again", both(write(rules + "a.md", "SHARED"), write(rules + "b.md", "SHARED-b")), both(move(rules + "a.md", rules + "b.md", "SHARED"), write(rules + "a.md", "BASE-new")), write(rules + "a.md", "BRANCH"), "BRANCH SHARED-b old", rules + "a.md, which the base moved or removed"],
	["a rule that landed in a linked folder, moved on by both", both(write("shared/k.md", "SHARED"), to("../../shared", rules + "sub")), both(write("shared/n.md", "LANDED"), step, move("shared/n.md", rules + "m.md", "BASE")), both(write("shared/n.md", "LANDED"), step, move("shared/n.md", rules + "p.md", "BRANCH")), "BRANCH SHARED old", "shared/n.md, which the base moved or removed"],
	["a plan that landed and went, beside a document a rule links to", both(write("docs/a.md", "SHARED"), to("../../docs/a.md", rules + "a.md")), both(write("docs/plan.md", "x"), step, remove("docs/plan.md"), step), both(write("docs/plan.md", "x"), step, remove("docs/plan.md"), step, write(rules + "n.md", "BRANCH")), "BRANCH SHARED old"],
	["a rule that landed through a chain of links, removed by the base", chain, both(to("../../links/a.md", rules + "a.md"), step, remove(rules + "a.md")), both(to("../../links/a.md", rules + "a.md"), step), "old"],
	["a rule that landed through a chain of links, pointed elsewhere by the base", chain, both(to("../../links/a.md", rules + "a.md"), step, to("../../docs/b.md", rules + "a.md")), both(to("../../links/a.md", rules + "a.md"), step), "BASE old"],
	["a folder the branch lists, the base moved a file out of it", both(write("policy/x.md", "SHARED-x"), write("policy/y.md", "SHARED-y")), move("policy/x.md", "docs/x.md", "SHARED-x"), config({ rules: ["policy"] }), "SHARED-x SHARED-y old", "policy/x.md, which the base moved or removed"],
	["an edited file neither lists any more, another rule both deleted", both(write("policy/x.md", "SHARED"), config({ rules: ["policy"] }), write(rules + "z.md", "SHARED-z")), both(remove(rules + "z.md"), config({ rules: [] })), both(remove(rules + "z.md"), config({ rules: [] }), write("policy/x.md", "BRANCH")), "old"],
	["the folder's file replaced by a sibling the base added", write(agents, "SHARED"), both(write("CLAUDE.md", "BASE-k"), write(agents, "BASE")), both(remove(agents), write("CLAUDE.md", "BASE-k")), "BASE-k"],
	["an edited rule the base moved and edited later, its name in use again", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "SHARED"), write(rules + "a.md", "BASE-new"), step, write(rules + "b.md", "BASE")), write(rules + "a.md", "BRANCH"), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["an edited AGENTS.md the base slimmed into a rule it edited later", write(agents, "SHARED"), both(move(agents, rules + "g.md", "SHARED"), write(agents, "BASE-slim"), step, write(rules + "g.md", "BASE")), write(agents, "BRANCH"), "BRANCH", "AGENTS.md, which the base moved or removed"],
	["a rule both moved, the base's copy edited later and its name in use again", write(rules + "a.md", "SHARED"), both(move(rules + "a.md", rules + "b.md", "SHARED"), write(rules + "a.md", "BASE-new"), step, write(rules + "b.md", "BASE")), move(rules + "a.md", rules + "c.md", "BRANCH"), "BRANCH old", rules + "a.md, which the base moved or removed"],
	["a listed file the branch kept unlisted and wrote anew, the base moved it leaving a link", listedNote, both(move("note.md", rules + "b.md", "BASE"), to(rules + "b.md", "note.md")), both(unlisted, write(rules + "c.md", "BRANCH")), "BRANCH old", "note.md, which the base moved or removed"],
	["a listed file both made a linked rule", listedNote, both(unlisted, to("../../note.md", rules + "note.md"), step, write("note.md", "BASE")), both(unlisted, to("../../note.md", rules + "note.md"), step, write(rules + "n.md", "BRANCH")), "BASE BRANCH old"],
	["an AGENTS.md both stopped listing by name", both(write(agents, "SHARED"), unlisted), both(config({ name: "x" }), step, write(agents, "BASE")), both(config({ name: "x" }), step, write(rules + "n.md", "BRANCH")), "BASE BRANCH"],
	["a listed file both turned into a listed folder", both(write("policy/x.md", "SHARED"), config({ context: ["AGENTS.md", "policy/x.md"] })), both(config({ rules: ["policy"] }), step, write("policy/x.md", "BASE")), both(config({ rules: ["policy"] }), step, write(rules + "n.md", "BRANCH")), "BASE BRANCH old"],
	["a plan that landed and went, beside a document linked from a linked folder", both(write("docs/a.md", "SHARED"), to("../docs/a.md", "shared/a.md"), to("../shared", ".agents/rules")), both(write("docs/plan.md", "x"), step, remove("docs/plan.md"), step), both(write("docs/plan.md", "x"), step, remove("docs/plan.md"), step, write("shared/n.md", "BRANCH")), "BRANCH SHARED old"],
	["the first rule that landed in a linked folder, moved on by both", both(write("shared/keep.txt", "k"), to("../../shared", rules + "sub")), both(write("shared/n.md", "LANDED"), step, move("shared/n.md", rules + "m.md", "BASE")), both(write("shared/n.md", "LANDED"), step, move("shared/n.md", rules + "p.md", "BRANCH")), "BRANCH old", "shared/n.md, which the base moved or removed"],
	["a rule that landed in a linked folder with rules only below it, moved on by both", both(write("shared/deep/k.md", "SHARED"), to("../../shared", rules + "sub")), both(write("shared/n.md", "LANDED"), step, move("shared/n.md", rules + "m.md", "BASE")), both(write("shared/n.md", "LANDED"), step, move("shared/n.md", rules + "p.md", "BRANCH")), "BRANCH SHARED old", "shared/n.md, which the base moved or removed"],
];
for (const [what, start, base, branch, loads, notice] of outcomes) test(`C5 what loads: ${what}`, async (t) => {
	const { dir, main, wt, session } = project(t);
	editing(main, start);
	commit(main);
	git(main, "update-ref", "refs/heads/start", "HEAD");
	git(wt, "reset", "-q", "--hard", "start");
	editing(main, base);
	commit(main);
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	editing(wt, branch);
	const h = session();
	await h.start();
	const picked = ["AGENTS.override.md", agents, "CLAUDE.md"].find((name) => existsSync(join(wt, name)));
	const { systemPrompt } = await h.prompt(picked ? [file(wt, picked)] : []);
	const texts = systemPrompt.replaceAll(dir, "").match(/\b(BASE|BRANCH|SHARED|LANDED)(-\w+)?|\bold\b|\bzed\b/g) ?? [];
	assert.deepEqual([...new Set(texts)].sort(), loads.split(" ").sort());
	assert.equal(h.notices.map((n) => n.message.match(/this branch changed (.*?) \(update/)?.[1] ?? n.message).join("\n"), notice ?? "");
});

test("C4-F002 the branch's own rule landed, then both renamed it", async (t) => {
	const { main, wt, advance, session } = project(t);
	for (const root of [main, wt]) put(join(root, rules, "n.md"), "SHARED");
	commit(wt);
	advance("landed");
	editing(main, move(rules + "n.md", rules + "m.md", "BASE"));
	advance();
	editing(wt, move(rules + "n.md", rules + "p.md", "BRANCH"));
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /BRANCH/);
	assert.doesNotMatch(systemPrompt, /BASE/);
	staysOnDisk(h, rules + "n.md");
});

test("C4-F003 a context file the branch made a link leaves the other folders their base", async (t) => {
	const { main, wt, advance, session } = project(t, { "CLAUDE.md": "SHARED", [rules + "k.md"]: "SHARED" });
	put(join(main, "CLAUDE.md"), "BASE sibling");
	put(join(main, rules, "k.md"), "BASE rule");
	advance();
	editing(wt, link(agents, "CLAUDE.md"));
	const h = session();
	await h.start();
	assert.match((await h.prompt([file(wt)])).systemPrompt, /old[^]*BASE rule/);
	assert.deepEqual(h.notices, []);
});

test("C4-F005 a rename of the base that only changes case is read from the base", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "Aa.md"]: "SHARED" });
	git(main, "mv", rules + "Aa.md", rules + "aa.md");
	put(join(main, rules, "aa.md"), "BASE");
	advance();
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /BASE/);
	assert.doesNotMatch(systemPrompt, /SHARED/);
	assert.deepEqual(h.notices, []);
});

test("renames the branch has no part in are read from the base", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "k.md"]: "rule k", "docs/other.md": "no instruction" });
	git(main, "mv", rules + "k.md", rules + "l.md");
	git(main, "rm", "docs/other.md");
	put(join(main, rules, "new.md"), "added after the fork, then renamed");
	commit(main);
	git(main, "mv", rules + "new.md", rules + "newer.md");
	advance();
	put(join(wt, "docs/other.md"), "the branch's work");
	put(join(wt, rules, "own.md"), "own rule");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	for (const text of [/latest/, /rule k/, /added after the fork/, /own rule/]) assert.match(systemPrompt, text);
	assert.equal(systemPrompt.match(/rule k/g)?.length, 1);
	assert.deepEqual(h.notices, []);
});

for (const edited of [false, true]) test(`C3-F001 the branch's own rename landed, then the base renamed it again (edited since: ${edited})`, async (t) => {
	// Alike enough that git calls each step a rename.
	const { main, wt, advance, session } = project(t, { [rules + "a.md"]: "one\ntwo\nthree\nfour\nfive\n" });
	for (const root of [main, wt]) git(root, "mv", rules + "a.md", rules + "b.md");
	commit(wt);
	advance("landed");
	git(main, "mv", rules + "b.md", rules + "c.md");
	put(join(main, rules, "c.md"), "one\ntwo\nthree\nfour\nfive\nBASE-TEXT\n");
	advance();
	if (edited) put(join(wt, rules, "b.md"), "branch rule");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, edited ? /branch rule/ : /latest[^]*BASE-TEXT/);
	assert.doesNotMatch(systemPrompt, edited ? /BASE-TEXT/ : /branch rule/);
	if (edited) staysOnDisk(h, rules + "b.md");
});

test("C3-F001 a deletion that landed hides no later rule", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "d.md"]: "one\ntwo\nthree\nfour\nfive\n" });
	for (const root of [main, wt]) git(root, "rm", "-q", rules + "d.md");
	commit(wt);
	advance("landed");
	put(join(main, rules, "e.md"), "one\ntwo\nthree\nfour\nfive\nwith some texts\n");
	advance();
	const h = session();
	await h.start();
	assert.match((await h.prompt([file(wt)])).systemPrompt, /latest[^]*with some texts/);
	assert.deepEqual(h.notices, []);
});

for (const [from, to, config] of [
	[agents, "docs/a.md", '{"context":["docs/a.md"]}'],
	[rules + "a.md", "guides/a.md", '{"rules":["guides"]}'],
	["sub/AGENTS.md", agents, ""],
	[agents, "sub/AGENTS.md", ""],
	[rules + "a.md", agents, ""],
] as const) test(`C3-F002 the branch changed ${from}, the base moved it to ${to}`, async (t) => {
	const { main, wt, advance, session } = project(t, { [from]: "BASE-TEXT, long enough to be found again", "sub/keep": "" });
	if (to !== agents) git(main, "mv", from, (put(join(main, to), ""), rmSync(join(main, to)), to));
	else git(main, "mv", "-f", from, to);
	if (config) put(join(main, layer), config);
	commit(main);
	git(main, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	void advance;
	put(join(wt, from), "BRANCH-OWN");
	const h = session(join(wt, "sub"));
	await h.start();
	const native = [agents, "sub/AGENTS.md"].filter((name) => existsSync(join(wt, name))).map((name) => file(wt, name));
	const { systemPrompt } = await h.prompt(native);
	assert.match(systemPrompt, /BRANCH-OWN/);
	assert.doesNotMatch(systemPrompt, /BASE-TEXT/);
	staysOnDisk(h, from);
});

test("C3-F003 a listed native file the branch left alone is read from the base beside a changed sibling", async (t) => {
	const { main, wt, advance, session } = project(t, { [layer]: '{"context":["AGENTS.md"]}' });
	put(join(main, "CLAUDE.md"), "added sibling");
	put(join(main, layer), '{"context":["AGENTS.md","CLAUDE.md"]}');
	advance();
	put(join(wt, "AGENTS.override.md"), "own override");
	const h = session();
	await h.start();
	const { systemPrompt } = await h.prompt([file(wt, "AGENTS.override.md")]);
	assert.match(systemPrompt, /own override[^]*latest[^]*added sibling/);
	assert.deepEqual(h.notices, []);
});

test("LR-F004 CRLF on disk is no change of the branch", async (t) => {
	const { main, wt, advance, session } = project(t, { [rules + "x.md"]: "one\ntwo\n", [rules + "same.md"]: "same\ntext\n" });
	for (const [name, text] of [["x.md", "one\r\ntwo\r\n"], ["same.md", "same\r\ntext\r\n"]] as const) put(join(wt, rules, name), text);
	put(join(main, rules, "x.md"), "three\n");
	advance();
	const h = session();
	await h.start();
	const { contextFiles, systemPrompt } = await h.prompt([file(wt)]);
	assert.match(systemPrompt, /three/);
	assert.doesNotMatch(systemPrompt, /two/);
	assert.doesNotMatch(contextFiles.find((f) => f.path.endsWith("same.md"))!.content, /differs/);
});

test("LR-F005 a main checkout says nothing about a base", async (t) => {
	const { main, trustFile } = project(t);
	const h = harness(main, { trustFile }, false);
	await h.start();
	assert.doesNotMatch(await report(h), /base not read/);
});

test("LR-F007 a timeout inside the main checkout keeps only the inner context", async (t) => {
	const { main, wt, trustFile } = project(t, {}, true);
	const h = harness(wt, { trustFile, baseTimeoutMs: 0 });
	await h.start();
	await report(h);
	assert.deepEqual((await h.prompt([file(main), file(wt)])).contextFiles, [file(wt)]);
});

test("LR-F008 one repository's failure is named and leaves the others their base", async (t) => {
	const fx = buildFixture();
	t.after(fx.cleanup);
	const wt = join(fx.umbrella, "worktrees", "service");
	git(fx.submodule, "worktree", "add", "-qb", "inside", wt);
	git(fx.submodule, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	put(join(fx.umbrella, agents), "umbrella advanced");
	git(fx.umbrella, "commit", "-qam", "instructions");
	git(fx.umbrella, "update-ref", "refs/remotes/origin/HEAD", "HEAD");
	git(fx.umbrella, "reset", "--hard", "HEAD^");
	wrapGit(t, fx.base, 'case "$PWD $* " in *"/worktrees/service "*" merge-base "*) echo "fatal: boom" >&2; exit 128;; esac');
	const h = harness(wt, { trustFile: fx.trusted });
	await h.start();
	assert.match((await h.prompt([file(fx.umbrella), file(wt)])).systemPrompt, /umbrella advanced/);
	assert.match(h.notices.map((n) => n.message).join("\n"), /svc.*Git read failed \(.*\); using disk/);
});

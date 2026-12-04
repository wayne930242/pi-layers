import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { buildFixture, SVC_MAIN_RULE, SVC_WORKTREE_RULE, type Fixture } from "./fixture.ts";
import { harness } from "./harness.ts";

let fx: Fixture;
before(() => {
	fx = buildFixture();
});
after(() => fx.cleanup());

const nativeAgents = (dir: string) => [{ path: join(dir, "AGENTS.md"), content: "native" }];

describe("contributions of a trusted layer", () => {
	test("2. the umbrella root: skills, prompts, MCP, no duplicate AGENTS.md", async () => {
		const h = harness(fx.umbrella, { trustFile: fx.trusted });
		await h.start();
		const found = await h.discover();
		assert.deepEqual(found?.skillPaths, [join(fx.umbrella, "skills")]);
		assert.deepEqual(found?.promptPaths, [join(fx.umbrella, "prompts")]);
		assert.deepEqual(h.mcp.get("hq"), { command: "node", args: ["-e", ""], cwd: fx.umbrella });
		const { contextFiles } = await h.prompt(nativeAgents(fx.umbrella));
		assert.equal(contextFiles.filter((f) => f.path === join(fx.umbrella, "AGENTS.md")).length, 1, "pi already loaded it");
	});

	test("4. a worktree of the submodule: umbrella AGENTS.md as context, the worktree's own rules", async () => {
		const h = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
		await h.start();
		const { contextFiles, systemPrompt } = await h.prompt(nativeAgents(fx.submoduleWorktree));
		const layerContext = contextFiles.find((f) => f.path === join(fx.umbrella, "AGENTS.md"));
		assert.ok(layerContext, "umbrella instructions added");
		assert.match(layerContext.content, new RegExp(`^# Layer acme instructions \\(${join(fx.umbrella, "AGENTS.md")}\\)`));
		assert.match(layerContext.content, /Umbrella instructions\./);
		assert.match(systemPrompt, new RegExp(SVC_WORKTREE_RULE));
		assert.doesNotMatch(systemPrompt, new RegExp(SVC_MAIN_RULE));
		const found = await h.discover();
		assert.deepEqual(found?.skillPaths, [join(fx.umbrella, "skills")]);
	});

	test("5. a worktree of the umbrella is trusted through the umbrella it stands for", async () => {
		const h = harness(fx.umbrellaWorktree, { trustFile: fx.trusted });
		await h.start();
		const found = await h.discover();
		assert.deepEqual(found?.skillPaths, [join(fx.umbrellaWorktree, "skills")]);
		assert.equal(h.notices.filter((n) => /not trusted/.test(n.message)).length, 0);
	});
});

describe("trust", () => {
	test("6. an untrusted layer at the checkout root does not load its rules as repository rules", async () => {
		const h = harness(fx.umbrella, { trustFile: fx.untrusted });
		await h.start();
		const { systemPrompt, append } = await h.prompt();
		assert.doesNotMatch(systemPrompt, /Outer umbrella rule/);
		assert.doesNotMatch(append, /svc-scope\.md/);
		assert.deepEqual(await h.read(join(fx.umbrella, "apps", "svc", "src", "main.ts")), []);
	});

	test("6. an untrusted umbrella loads nothing and says so once", async () => {
		const h = harness(join(fx.submodule, "src"), { trustFile: fx.untrusted });
		await h.start();
		await h.start();
		const found = await h.discover();
		assert.deepEqual(found?.skillPaths ?? [], []);
		assert.deepEqual(found?.promptPaths ?? [], []);
		assert.equal(h.mcp.size, 0);
		const warnings = h.notices.filter((n) => /not trusted/.test(n.message));
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!.message, new RegExp(fx.umbrella));
		assert.ok(warnings[0]!.message.includes(fx.untrusted), "names the trust file");
		const { systemPrompt } = await h.prompt();
		assert.doesNotMatch(systemPrompt, /Outer umbrella rule/);
		// The submodule's own rules are its project's, not the layer's.
		assert.match(systemPrompt, new RegExp(SVC_MAIN_RULE));
	});
});

describe("rules", () => {
	test("7. unscoped inlined outer to inner, scoped as pointers, injected once on touch", async () => {
		const h = harness(join(fx.submodule, "src"), { trustFile: fx.trusted });
		await h.start();
		const { contextFiles, append } = await h.prompt();
		const order = contextFiles.map((f) => f.path);
		const outer = order.indexOf(join(fx.umbrella, ".agents", "rules", "outer.md"));
		const inner = order.indexOf(join(fx.submodule, ".agents", "rules", "svc.md"));
		assert.ok(outer >= 0 && inner > outer, `outer before inner: ${order.join(", ")}`);
		assert.match(append, /svc-scope\.md — applies when working on: apps\/svc\/\*\*\/\*\.ts/);
		assert.match(append, /svc-src\.md — applies when working on: src\/\*\*\/\*\.ts/);
		assert.doesNotMatch(append, /Umbrella rule for service sources/);

		const first = await h.read(join(fx.submodule, "src", "main.ts"));
		assert.equal(first.length, 2);
		assert.match(first.join("\n"), /Umbrella rule for service sources/);
		assert.match(first.join("\n"), /Service source rule/);
		assert.deepEqual(await h.read(join(fx.submodule, "src", "main.ts")), [], "once per session");
		assert.deepEqual(await h.read(join(fx.umbrella, "docs", "readme.md")), []);
		await h.fire("session_compact");
		assert.equal((await h.read(join(fx.submodule, "src", "main.ts"), "edit")).length, 2, "re-armed after compaction");
	});

	test("7. an umbrella rule scoped by logical path matches a file in the outside worktree", async () => {
		const h = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
		await h.start();
		const added = await h.read("src/main.ts");
		assert.match(added.join("\n"), /Umbrella rule for service sources/);
	});
});

describe("events and command", () => {
	test("emits the resolution and answers a query", async () => {
		const h = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
		await h.start();
		const resolved = h.emitted.find((e) => e.channel === "pi-layers:resolved")?.data as { layers: Array<{ name: string; trusted: boolean; viaLogical: boolean }> };
		assert.deepEqual(resolved.layers.map((l) => [l.name, l.trusted, l.viaLogical]), [["acme", true, true]]);
		assert.deepEqual(h.query(), resolved);
	});

	test("contributes.context lists what is injected: existing files pi has not loaded itself", async () => {
		const atRoot = harness(fx.umbrella, { trustFile: fx.trusted });
		await atRoot.start();
		const contextOf = (h: ReturnType<typeof harness>) => (h.emitted.filter((e) => e.channel === "pi-layers:resolved").at(-1)?.data as { layers: Array<{ contributes: { context: string[] } }> }).layers[0]?.contributes.context;
		const readme = join(fx.umbrella, "docs", "readme.md");
		assert.deepEqual(contextOf(atRoot), [readme], "pi loads the root's AGENTS.md itself; missing files are not listed");
		const { contextFiles } = await atRoot.prompt(nativeAgents(fx.umbrella));
		assert.deepEqual(contextFiles.filter((f) => f.path.startsWith(join(fx.umbrella, "docs"))).map((f) => f.path), [readme]);

		const outside = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
		await outside.start();
		assert.deepEqual(contextOf(outside), [join(fx.umbrella, "AGENTS.md"), readme]);
	});

	test("a query sent before the first session start is answered once the resolution is ready", async () => {
		const h = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
		const answers: unknown[] = [];
		h.emit("pi-layers:query", { reply: (resolution: unknown) => answers.push(resolution) });
		assert.equal(answers.length, 0);
		await h.start();
		assert.equal(answers.length, 1);
		assert.deepEqual((answers[0] as { layers: Array<{ name: string }> }).layers.map((l) => l.name), ["acme"]);
		await h.fire("session_start", { reason: "reload" });
		assert.equal(answers.length, 1, "answered once");
	});

	test("8. an invalid layer.json is a visible warning", async () => {
		const h = harness(join(fx.broken, "sub"), { trustFile: fx.trusted });
		await h.start();
		assert.equal(h.notices.filter((n) => n.type === "warning" && n.message.includes(join(fx.broken, ".pi", "layer.json"))).length, 1);
	});

	test("/layers lists layers, trust and contributions", async () => {
		const h = harness(fx.submoduleWorktree, { trustFile: fx.trusted });
		await h.start();
		await h.run("layers");
		const text = h.notices.at(-1)?.message ?? "";
		assert.match(text, /acme/);
		assert.match(text, /trusted/);
		assert.match(text, /skills/);
		assert.match(text, /mcp: hq/);
	});

	test("re-resolves when the trust file changes between sessions", async () => {
		const file = join(fx.base, "agent", "later.json");
		writeFileSync(file, JSON.stringify({ trusted: [] }));
		const h = harness(fx.umbrella, { trustFile: file });
		await h.start();
		assert.deepEqual((await h.discover())?.skillPaths ?? [], []);
		writeFileSync(file, JSON.stringify({ trusted: [fx.umbrella] }));
		await h.fire("session_start", { reason: "reload" });
		assert.deepEqual((await h.discover())?.skillPaths, [join(fx.umbrella, "skills")]);
	});
});

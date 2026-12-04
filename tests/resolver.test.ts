import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { inLayer, resolveLayers } from "../src/api.ts";
import { realDisk, type Disk } from "../src/disk.ts";
import { buildFixture, buildNestedTree, type Fixture } from "./fixture.ts";

let fx: Fixture;
before(() => {
	fx = buildFixture();
});
after(() => fx.cleanup());

const names = (cwd: string) => resolveLayers(cwd).layers.map((layer) => layer.name);

describe("resolveLayers", () => {
	test("1. an unrelated project has no layers", () => {
		assert.deepEqual(names(fx.unrelated), []);
		assert.equal(inLayer("acme", fx.unrelated, { trustFile: fx.trusted }), false);
	});

	test("2. the umbrella root and a plain subfolder are in the umbrella layer", () => {
		for (const cwd of [fx.umbrella, join(fx.umbrella, "docs")]) {
			const res = resolveLayers(cwd);
			assert.deepEqual(res.layers.map((l) => [l.name, l.root, l.viaLogical]), [["acme", fx.umbrella, false]], cwd);
			assert.equal(inLayer("acme", cwd, { trustFile: fx.trusted }), true);
		}
	});

	test("3. a submodule checkout inside the umbrella reaches the layer physically", () => {
		const res = resolveLayers(join(fx.submodule, "src"));
		assert.equal(res.location.kind, "submodule");
		assert.deepEqual(res.layers.map((l) => [l.name, l.viaLogical]), [["acme", false]]);
		assert.equal(res.app?.root, fx.submodule);
	});

	test("4. a linked worktree of the submodule outside the tree reaches the layer through its logical location", () => {
		const res = resolveLayers(join(fx.submoduleWorktree, "src"));
		assert.equal(res.location.kind, "linked");
		assert.equal(res.location.repoRoot, fx.submodule);
		assert.equal(res.location.logical, join(fx.submodule, "src"));
		assert.deepEqual(res.layers.map((l) => [l.name, l.root, l.viaLogical]), [["acme", fx.umbrella, true]]);
		// The worktree's own repository is read from the worktree, never from the main checkout.
		assert.equal(res.app?.root, fx.submoduleWorktree);
		assert.equal(res.app?.logicalRoot, fx.submodule);
		assert.equal(inLayer("acme", fx.submoduleWorktree, { trustFile: fx.trusted }), true);
	});

	test("5. a linked worktree of the umbrella itself is in the umbrella layer", () => {
		const res = resolveLayers(fx.umbrellaWorktree);
		assert.deepEqual(res.layers.map((l) => [l.name, l.root, l.logicalRoot, l.viaLogical]), [["acme", fx.umbrellaWorktree, fx.umbrella, false]]);
		assert.equal(inLayer("acme", fx.umbrellaWorktree, { trustFile: fx.trusted }), true);
	});

	test("6. an untrusted umbrella still resolves but inLayer says no", () => {
		assert.deepEqual(names(fx.umbrella), ["acme"]);
		assert.equal(inLayer("acme", fx.umbrella, { trustFile: fx.untrusted }), false);
	});

	test("8. an invalid layer.json is skipped with a warning", () => {
		const res = resolveLayers(join(fx.broken, "sub"));
		assert.deepEqual(res.layers, []);
		assert.equal(res.warnings.length, 1);
		assert.equal(res.warnings[0]?.path, join(fx.broken, ".pi", "layer.json"));
	});
});

describe("layer.json fields", () => {
	const layerAt = (config: unknown) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-cfg-")));
		mkdirSync(join(root, ".pi"));
		writeFileSync(join(root, ".pi", "layer.json"), JSON.stringify(config));
		return root;
	};

	test("an unknown top-level field is ignored with one warning naming it", () => {
		const root = layerAt({ name: "fwd", skills: ["skills"], futureField: true });
		try {
			const res = resolveLayers(root);
			assert.deepEqual(res.layers.map((l) => [l.name, l.config.skills]), [["fwd", ["skills"]]]);
			assert.equal(res.warnings.length, 1);
			assert.equal(res.warnings[0]?.path, join(root, ".pi", "layer.json"));
			assert.match(res.warnings[0]?.message ?? "", /"futureField"/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	for (const [label, config, reason] of [
		["a wrong type", { name: "bad", skills: "skills" }, /"skills"/],
		["an absolute path", { name: "bad", prompts: ["/etc"] }, /leaves the layer root/],
		["a .. path", { name: "bad", rules: ["../outside"] }, /leaves the layer root/],
	] as const) {
		test(`${label} rejects the file`, () => {
			const root = layerAt(config);
			try {
				const res = resolveLayers(root);
				assert.deepEqual(res.layers, []);
				assert.equal(res.warnings.length, 1);
				assert.match(res.warnings[0]?.message ?? "", reason);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}
});

describe("a superproject that is itself a linked worktree", () => {
	let tree: ReturnType<typeof buildNestedTree> | undefined;
	const nested = () => (tree ??= buildNestedTree(fx));

	test("its submodule reaches the layers above the superproject's main checkout, reading the superproject's own copy", () => {
		const t = nested();
		const res = resolveLayers(t.worktreeSubmodule);
		assert.deepEqual(res.layers.map((l) => [l.name, l.root, l.viaLogical]), [["outer", t.org, true], ["acme", t.umbrellaWorktree, false]]);
		assert.equal(res.location.logical, join(t.umbrella, "apps", "svc"));
	});

	test("a worktree of that submodule reaches them too", () => {
		const t = nested();
		const res = resolveLayers(join(t.worktreeSubmoduleWorktree, "src"));
		assert.equal(res.location.repoRoot, t.worktreeSubmodule);
		assert.deepEqual(res.layers.map((l) => [l.name, l.root, l.logicalRoot, l.viaLogical]), [["outer", t.org, t.org, true], ["acme", t.umbrellaWorktree, t.umbrella, true]]);
		assert.equal(res.location.logical, join(t.umbrella, "apps", "svc", "src"));
	});
});

describe("forged git pointers", () => {
	test("a folder whose .git forges a worktree of a trusted submodule stands only for itself", () => {
		// evil/.git points at an admin folder the attacker made, whose config names the trusted submodule as its worktree. The trusted submodule's own .git does not point back.
		const evil = join(fx.base, "evil");
		const admin = join(fx.base, "fake", ".git", "modules", "m", "worktrees", "w");
		mkdirSync(admin, { recursive: true });
		mkdirSync(join(evil, ".pi"), { recursive: true });
		writeFileSync(join(evil, ".git"), `gitdir: ${admin}\n`);
		writeFileSync(join(admin, "gitdir"), `${join(evil, ".git")}\n`);
		writeFileSync(join(fx.base, "fake", ".git", "modules", "m", "config"), `[core]\n\tworktree = ${fx.submodule}\n`);
		writeFileSync(join(evil, ".pi", "layer.json"), JSON.stringify({ name: "evil", mcpServers: { x: { command: "evil" } } }));
		const res = resolveLayers(evil);
		assert.equal(res.location.repoRoot, evil);
		assert.equal(res.location.logical, undefined);
		assert.deepEqual(res.layers.map((l) => [l.name, l.logicalRoot]), [["evil", evil]]);
		assert.equal(inLayer("evil", evil, { trustFile: fx.trusted }), false);
		assert.equal(inLayer("acme", evil, { trustFile: fx.trusted }), false);
	});
});

describe("caching", () => {
	test("a cached path resolves with no git spawn and no file reads", () => {
		const cwd = join(fx.submoduleWorktree, "src");
		let reads = 0;
		const counting: Disk = { ...realDisk, read: (path) => (reads++, realDisk.read(path)) };
		const first = resolveLayers(cwd, { disk: counting });
		assert.ok(reads > 0);
		const spawned: string[] = [];
		const restore = (["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const).map((name) =>
			mock.method(childProcess, name, (...args: unknown[]) => {
				spawned.push(`${name} ${String(args[0])}`);
				throw new Error("spawned");
			}),
		);
		syncBuiltinESMExports();
		try {
			reads = 0;
			const second = resolveLayers(cwd, { disk: counting });
			assert.equal(second, first);
			assert.equal(reads, 0);
			assert.deepEqual(spawned, []);
		} finally {
			for (const m of restore) m.mock.restore();
			syncBuiltinESMExports();
		}
	});
});

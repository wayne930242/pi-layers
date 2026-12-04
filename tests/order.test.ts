import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { resourcePaths } from "../src/context.ts";
import { resolveLayers } from "../src/api.ts";

// pi keeps the first skill or prompt of a name it meets in the paths it is given, so the inner layer's folders come first: the inner layer wins, as for MCP servers.

let base: string;
before(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-order-")));
});
after(() => rmSync(base, { recursive: true, force: true }));

test("skill and prompt folders are passed inner layer first", () => {
	const outer = join(base, "outer");
	const inner = join(outer, "inner");
	for (const [dir, name] of [[outer, "outer"], [inner, "inner"]] as const) {
		mkdirSync(join(dir, ".pi"), { recursive: true });
		mkdirSync(join(dir, "skills"), { recursive: true });
		mkdirSync(join(dir, "prompts"), { recursive: true });
		writeFileSync(join(dir, ".pi", "layer.json"), JSON.stringify({ name, skills: ["skills"], prompts: ["prompts"] }));
	}
	const cwd = join(inner, "app");
	mkdirSync(cwd);
	const resolution = resolveLayers(cwd, { home: join(base, "nowhere") });
	assert.deepEqual(resolution.layers.map((l) => l.name), ["outer", "inner"]);
	const paths = resourcePaths(resolution, resolution.layers);
	assert.deepEqual(paths.skillPaths, [join(inner, "skills"), join(outer, "skills")]);
	assert.deepEqual(paths.promptPaths, [join(inner, "prompts"), join(outer, "prompts")]);
});

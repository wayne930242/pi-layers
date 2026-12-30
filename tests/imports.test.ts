import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Pi reloads extension TypeScript on /reload, but Node caches native .js/.mjs modules for the
// life of the process. A relative JavaScript import would keep an old version after an upgrade.
test("extension code imports relative modules only as .ts", () => {
	for (const name of readdirSync(join(root, "src")).filter((file) => file.endsWith(".ts"))) {
		const source = readFileSync(join(root, "src", name), "utf8");
		for (const [, specifier] of source.matchAll(/from\s+["'](\.[^"']*)["']/g)) {
			assert.match(specifier ?? "", /\.ts$/, `src/${name} imports ${specifier}`);
		}
	}
});

// Only the background base reader starts Git. The resolver and its API stay process-free.
test("only the linked-worktree base reader imports child_process", () => {
	const imports = readdirSync(join(root, "src")).filter((file) => file.endsWith(".ts") && /child_process/.test(readFileSync(join(root, "src", file), "utf8")));
	assert.deepEqual(imports, ["base-tree.ts"]);
});

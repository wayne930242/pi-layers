import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// A FIFO where a file is expected must not block session start. A blocking read cannot be timed out in-process, so each probe runs in a child with a time limit.

const api = fileURLToPath(new URL("../src/api.ts", import.meta.url));

function probe(cwd: string): { layers: number; warnings: number } {
	const script = `import { resolveLayers } from ${JSON.stringify(api)}; const r = resolveLayers(${JSON.stringify(cwd)}); console.log(JSON.stringify({ layers: r.layers.length, warnings: r.warnings.length }));`;
	const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 5000, killSignal: "SIGKILL", encoding: "utf8" });
	return JSON.parse(out) as { layers: number; warnings: number };
}

function tree(): string {
	return realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-fifo-")));
}

test("a FIFO at .pi/layer.json is no layer and does not block", () => {
	const root = tree();
	try {
		mkdirSync(join(root, ".pi"));
		execFileSync("mkfifo", [join(root, ".pi", "layer.json")]);
		assert.deepEqual(probe(root), { layers: 0, warnings: 0 });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a FIFO at .git is no checkout and does not block", () => {
	const root = tree();
	try {
		execFileSync("mkfifo", [join(root, ".git")]);
		mkdirSync(join(root, "sub"));
		assert.deepEqual(probe(join(root, "sub")), { layers: 0, warnings: 0 });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

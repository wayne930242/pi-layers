import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { harness } from "./harness.ts";

// A trusted layer that lists a path that is not there (an uninitialised submodule, a renamed folder) says so once, in a notice, in `/layers` and in the resolved event. Defaults it did not list are not reported.

let base: string;
let trustFile: string;
before(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-missing-")));
	trustFile = join(base, "trust.json");
	writeFileSync(trustFile, JSON.stringify({ trusted: [base] }));
});
after(() => rmSync(base, { recursive: true, force: true }));

const layerAt = (name: string, config: Record<string, unknown>) => {
	const root = join(base, name);
	mkdirSync(join(root, ".pi"), { recursive: true });
	mkdirSync(join(root, "skills"), { recursive: true });
	writeFileSync(join(root, ".pi", "layer.json"), JSON.stringify({ name, ...config }));
	return root;
};

const missingNotices = (h: ReturnType<typeof harness>) => h.notices.filter((n) => n.type === "warning" && /do not exist/.test(n.message));
const resolved = (h: ReturnType<typeof harness>) => h.emitted.filter((e) => e.channel === "pi-layers:resolved").at(-1)?.data as { layers: Array<{ name: string; missing: string[] }> };

describe("listed paths that do not exist", () => {
	test("one warning per layer naming every missing listed path, also in /layers and the event", async () => {
		const root = layerAt("listed", { skills: ["skills", "vendor/skills"], prompts: ["prompts"], rules: ["rules"], context: ["docs/guide.md"] });
		const h = harness(root, { trustFile });
		await h.start();
		await h.start();
		const notices = missingNotices(h);
		assert.equal(notices.length, 1, "once per layer");
		const missing = ["vendor/skills", "prompts", "rules", "docs/guide.md"].map((path) => join(root, path));
		for (const path of missing) assert.ok(notices[0]!.message.includes(path), `${path} in ${notices[0]!.message}`);
		assert.doesNotMatch(notices[0]!.message, new RegExp(`${join(root, "skills")}[,\\s]|${join(root, "skills")}$`));
		assert.deepEqual(resolved(h).layers.map((l) => [l.name, l.missing]), [["listed", missing]]);
		await h.run("layers");
		const text = h.notices.at(-1)?.message ?? "";
		assert.match(text, /missing: /);
		for (const path of missing) assert.ok(text.includes(path), `/layers names ${path}`);
	});

	test("defaults the layer did not list are not reported", async () => {
		const root = layerAt("defaults", {});
		const h = harness(root, { trustFile });
		await h.start();
		assert.equal(missingNotices(h).length, 0);
		assert.deepEqual(resolved(h).layers.map((l) => [l.name, l.missing]), [["defaults", []]]);
	});

	test("an untrusted layer is not checked", async () => {
		const root = layerAt("untrusted", { skills: ["nope"] });
		const none = join(base, "none.json");
		writeFileSync(none, JSON.stringify({ trusted: [] }));
		const h = harness(root, { trustFile: none });
		await h.start();
		assert.equal(missingNotices(h).length, 0);
		assert.deepEqual(resolved(h).layers.map((l) => l.missing), [[]]);
	});
});

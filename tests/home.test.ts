import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { resolveLayers } from "../src/api.ts";
import { ancestors } from "../src/disk.ts";
import { buildFixture, type Fixture } from "./fixture.ts";

// The ancestor walk stops at the user's home folder for folders inside it; folders outside it walk to their root.

const layer = (dir: string, name: string) => {
	mkdirSync(join(dir, ".pi"), { recursive: true });
	writeFileSync(join(dir, ".pi", "layer.json"), JSON.stringify({ name }));
};

let base: string;
let fx: Fixture;
before(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-home-")));
	fx = buildFixture();
});
after(() => {
	rmSync(base, { recursive: true, force: true });
	fx.cleanup();
});

describe("posix home stop", () => {
	test("inside home: a layer above home is not found, home itself is", () => {
		const home = join(base, "a", "home");
		const cwd = join(home, "work", "proj");
		mkdirSync(cwd, { recursive: true });
		layer(join(base, "a"), "above");
		layer(home, "home");
		layer(join(home, "work"), "work");
		assert.deepEqual(resolveLayers(cwd, { home }).layers.map((l) => l.name), ["home", "work"]);
	});

	test("outside home: the walk reaches an umbrella layer up the tree", () => {
		const home = join(base, "b", "home");
		mkdirSync(home, { recursive: true });
		const umbrella = join(base, "b", "srv", "work", "umbrella");
		const cwd = join(umbrella, "app");
		mkdirSync(cwd, { recursive: true });
		layer(join(base, "b"), "outer");
		layer(umbrella, "umbrella");
		assert.deepEqual(resolveLayers(cwd, { home }).layers.map((l) => l.name), ["outer", "umbrella"]);
	});

	test("the logical chain stops at home too", () => {
		// The submodule worktree lives outside home; the submodule it stands for is inside it, below the home folder, so the umbrella layer above home is out of reach.
		const home = join(fx.umbrella, "apps");
		assert.deepEqual(resolveLayers(join(fx.submoduleWorktree, "src"), { home }).layers, []);
		assert.deepEqual(resolveLayers(join(fx.submodule, "src"), { home }).layers, []);
		// With home elsewhere the same worktree still reaches it.
		assert.deepEqual(resolveLayers(join(fx.submoduleWorktree, "src"), { home: join(base, "nowhere") }).layers.map((l) => l.name), ["acme"]);
	});
});

describe("posix ancestors", () => {
	test("exact compare", () => {
		assert.deepEqual(ancestors("/home/me/work", "/home/me", path.posix), ["/home/me", "/home/me/work"]);
		assert.deepEqual(ancestors("/home/me/work", "/home/me/", path.posix), ["/home/me", "/home/me/work"]);
		assert.deepEqual(ancestors("/home/Me/work", "/home/me", path.posix), ["/", "/home", "/home/Me", "/home/Me/work"]);
		assert.deepEqual(ancestors("/srv/work/x", "/home/me", path.posix), ["/", "/srv", "/srv/work", "/srv/work/x"]);
		assert.deepEqual(ancestors("/home/me", "/home/me", path.posix), ["/home/me"]);
		assert.deepEqual(ancestors("/home/meow/x", "/home/me", path.posix), ["/", "/home", "/home/meow", "/home/meow/x"]);
	});
});

describe("win32 ancestors", () => {
	const w = path.win32;
	test("stops at home ignoring letter case and separators", () => {
		const want = ["C:\\Users\\Me", "C:\\Users\\Me\\work", "C:\\Users\\Me\\work\\proj"];
		for (const home of ["C:\\Users\\Me", "c:\\users\\me", "C:/Users/Me", "c:/USERS/me/", "C:\\Users\\Me\\"]) assert.deepEqual(ancestors("C:\\Users\\Me\\work\\proj", home, w), want, home);
		assert.deepEqual(ancestors("c:/users/me/work", "C:\\Users\\Me", w), ["c:/users/me", "c:/users/me/work"]);
	});

	test("another drive walks to its root", () => {
		assert.deepEqual(ancestors("D:\\work\\proj", "C:\\Users\\Me", w), ["D:\\", "D:\\work", "D:\\work\\proj"]);
	});

	test("outside home on the same drive walks to the drive root", () => {
		assert.deepEqual(ancestors("C:\\srv\\work", "C:\\Users\\Me", w), ["C:\\", "C:\\srv", "C:\\srv\\work"]);
		assert.deepEqual(ancestors("C:\\Users\\Meow\\x", "C:\\Users\\Me", w), ["C:\\", "C:\\Users", "C:\\Users\\Meow", "C:\\Users\\Meow\\x"]);
	});
});

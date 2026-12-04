import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLayerConfig } from "../src/layer-config.ts";

// Every platform refuses a path that leaves the layer root, whichever separator or drive form it uses:
// a layer.json written on one system can be read on another.
const leaving = ["..\\outside", "..\\..\\x", "a\\..\\..\\x", "../outside", "a/../../x", "\\abs", "/abs", "C:\\abs", "C:rel", "c:/abs", "\\\\server\\share"];

for (const entry of leaving) {
	test(`refuses ${JSON.stringify(entry)}`, () => {
		const result = parseLayerConfig(JSON.stringify({ name: "l", skills: [entry] }), "/root/l");
		assert.ok("error" in result, `accepted ${entry}`);
		assert.match(result.error, /leaves the layer root/);
	});
}

test("returns paths in the portable / form", () => {
	const result = parseLayerConfig(JSON.stringify({ name: "l", rules: ["a\\b", "./c//d/"] }), "/root/l");
	assert.ok(!("error" in result));
	assert.deepEqual(result.config.rules, ["a/b", "c/d/"]);
});

for (const entry of ["skills", "a/../b", "a\\b", "./x", "..x", "x..", ".agents/rules"]) {
	test(`accepts ${JSON.stringify(entry)}`, () => {
		const result = parseLayerConfig(JSON.stringify({ name: "l", rules: [entry] }), "/root/l");
		assert.ok(!("error" in result), `refused ${entry}`);
	});
}

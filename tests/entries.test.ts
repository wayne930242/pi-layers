import assert from "node:assert/strict";
import { test } from "node:test";
import { blocksOf, entriesOf, rewrite, sentencesOf } from "../src/entries.ts";

const sample = `---
paths: "*.ts"
---

# Title

Intro line one
line two.

- first
  - child

  more of first
- second
1. third

| a | b |
| - | - |
| 1 | 2 |

## Code

\`\`\`sh
# no heading

- no item
\`\`\`
<!-- a
note -->
Last
----
end`;

test("entries: an item with its children, a paragraph, a table, a code block; headings are none", () => {
	const { lead, blocks } = blocksOf(sample);
	assert.equal(lead + blocks.map((b) => b.text + b.gap).join(""), sample, "nothing is lost");
	assert.deepEqual(blocks.map((b) => [b.kind, b.line]), [["header", 1], ["heading", 5], ["text", 7], ["item", 10], ["item", 14], ["item", 15], ["table", 17], ["heading", 21], ["code", 23], ["comment", 28], ["heading", 30], ["text", 32]]);
	assert.equal(entriesOf("a.md", sample)[2]!.text, "- first\n  - child\n\n  more of first");
});

test("an id holds for its file, its text and its number among equal ones", () => {
	const ids = (file: string, text: string) => entriesOf(file, text).map((e) => e.id);
	const [one, two] = ids("a.md", "- x\n- x\n");
	assert.equal(two, `${one}-2`);
	assert.deepEqual(ids("a.md", "# New\n\npara\n\n- x\r\n"), [ids("a.md", "para")[0], one]);
	assert.notEqual(ids("b.md", "- x")[0], one);
});

test("a rewrite puts the new wording where the old entry stood and leaves the rest byte for byte", () => {
	const text = "# A\n\n- one\n- two\n\n## B\n\nonly\n\n## C\n\nlast\n";
	const id = (line: string) => entriesOf("f", text).find((e) => e.text === line)!.id;
	const run = (drop: string[], ...add: Parameters<typeof rewrite>[3][number][]) => rewrite("f", text, new Set(drop.map(id)), add);
	assert.equal(run(["- one"], { text: "- 1", at: id("- one") }), text.replace("- one", "- 1"));
	assert.equal(run(["- one"], { text: "uno\ndue", at: id("- one") }), text.replace("- one", "- uno\n  due"), "plain wording in the place of an item is an item");
	assert.equal(run(["only"]), "# A\n\n- one\n- two\n\n## C\n\nlast\n", "an emptied section goes with its heading");
	assert.equal(run(["last"], { text: "new", at: id("last") }), text.replace("last", "new"));
	assert.equal(run([], { text: "- three", under: "A" }), text.replace("last\n", "last\n\n- three\n"));
	assert.equal(run([], { text: "more", under: "## b" }), text.replace("only\n", "only\n\nmore\n"));
	assert.equal(run([], { text: "end" }), `${text}\nend\n`);
	assert.equal(run(["- two"]), text.replace("- two\n", ""));
	assert.throws(() => run([], { text: "x", under: "Z" }), /no heading/);
	assert.equal(rewrite("f", "a\r\n\r\nb\r\n", new Set(), [{ text: "c" }]), "a\r\n\r\nb\r\n\r\nc\r\n");
	assert.equal(rewrite("f", "", new Set(), [{ text: "- c\n\n" }]), "- c\n");
});

test("sentences are compared by their letters; code and short ones do not count", () => {
	const keys = (text: string) => [...sentencesOf(text).keys()];
	assert.deepEqual(keys("- Use `tabs` in every file. Yes.\n"), keys("Use tabs in\n**every** file"));
	assert.deepEqual(keys("```\nrun the whole thing\n```\n- ok\n"), []);
	assert.equal(keys("部署前先跑測試。合併後再發版。").length, 2);
});

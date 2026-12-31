import { createHash } from "node:crypto";

// Instruction files as entries: one list item with its children, one paragraph, or any other block such as a table or a code block. Headings only give places; they are no entries.

export interface Block {
	kind: "header" | "heading" | "divider" | "item" | "table" | "code" | "comment" | "text";
	text: string;
	/** Counted from 1. */
	line: number;
	/** The line breaks between this block and the next. */
	gap: string;
}

export interface Entry {
	id: string;
	/** The file as its repository names it. */
	file: string;
	line: number;
	text: string;
	/** A short hash of the text with the header of its file and the headings it stands under, which say what it is about. */
	said: string;
}

const HEADER = /^\uFEFF?---\n[\s\S]*?\n---(?=\n|$)/;
const ITEM = /^( *)(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const DIVIDER = /^ {0,3}(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/;
const FENCE = /^ *(`{3,}|~{3,})/;
const indent = (line: string) => line.length - line.trimStart().length;

/** Blocks in order. `lead + every text and gap` is the input with LF line endings. */
export function blocksOf(input: string): { lead: string; blocks: Block[] } {
	const text = input.replaceAll("\r\n", "\n");
	const blocks: Block[] = [];
	const header = HEADER.exec(text)?.[0];
	const lines = text.split("\n");
	let at = 0;
	const starts = (i: number) => HEADING.test(lines[i]!) || FENCE.test(lines[i]!) || ITEM.test(lines[i]!) || DIVIDER.test(lines[i]!) || lines[i]!.trimStart().startsWith("<!--");
	const blank = (i: number) => !lines[i]!.trim();
	/** The line after the fence that opens at `i`. */
	const fenced = (i: number) => {
		const mark = FENCE.exec(lines[i]!)![1]!;
		for (let j = i + 1; j < lines.length; j++) if (lines[j]!.trim().startsWith(mark) && !lines[j]!.trim().slice(mark.length).replaceAll(mark[0]!, "")) return j + 1;
		return lines.length;
	};
	const item = (i: number) => {
		const own = indent(lines[i]!);
		let j = i + 1;
		while (j < lines.length) {
			if (blank(j)) {
				let next = j;
				while (next < lines.length && blank(next)) next++;
				if (next === lines.length || indent(lines[next]!) <= own) return j;
				j = next;
			}
			if (indent(lines[j]!) <= own && starts(j)) return j;
			j = FENCE.test(lines[j]!) ? fenced(j) : j + 1;
		}
		return j;
	};
	const add = (kind: Block["kind"], end: number) => {
		const start = at;
		let next = end;
		while (next < lines.length && blank(next)) next++;
		blocks.push({ kind, line: start + 1, text: lines.slice(start, end).join("\n"), gap: end === lines.length ? "" : "\n" + lines.slice(end, next).map((line, i) => (end + i === lines.length - 1 ? line : `${line}\n`)).join("") });
		at = next;
	};
	if (header) add("header", header.split("\n").length);
	const before = at;
	while (at < lines.length && blank(at)) at++;
	const lead = header ? "" : lines.slice(before, at).map((line, i) => (before + i === lines.length - 1 ? line : `${line}\n`)).join("");
	while (at < lines.length) {
		const line = lines[at]!;
		if (HEADING.test(line)) add("heading", at + 1);
		else if (FENCE.test(line)) add("code", fenced(at));
		else if (DIVIDER.test(line)) add("divider", at + 1);
		else if (ITEM.test(line)) add("item", item(at));
		else if (line.trimStart().startsWith("<!--")) {
			let end = at;
			while (end < lines.length - 1 && !lines[end]!.includes("-->")) end++;
			add("comment", end + 1);
		} else {
			const underlined = at + 1 < lines.length && /^ {0,3}(?:=+|-+) *$/.test(lines[at + 1]!);
			let end = at + (underlined ? 2 : 1);
			while (!underlined && end < lines.length && !blank(end) && !starts(end)) end++;
			add(underlined ? "heading" : line.trimStart().startsWith("|") ? "table" : "text", end);
		}
	}
	return { lead, blocks };
}

const isEntry = (block: Block) => block.kind !== "heading" && block.kind !== "divider";
const hash = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 8);

/** The id of each block, from its file, its text and its number among equal ones; undefined where the block is no entry. */
function idsOf(file: string, blocks: readonly Block[]): (string | undefined)[] {
	const count = new Map<string, number>();
	return blocks.map((block) => {
		if (!isEntry(block)) return undefined;
		const id = hash(`${file}\0${block.text}`), n = (count.get(id) ?? 0) + 1;
		count.set(id, n);
		return n === 1 ? id : `${id}-${n}`;
	});
}

export function entriesOf(file: string, text: string): Entry[] {
	const { blocks } = blocksOf(text);
	const ids = idsOf(file, blocks);
	const over: Block[] = [];
	return blocks.flatMap((block, i) => {
		if (block.kind === "heading") {
			while (over.length && over.at(-1)!.kind === "heading" && depth(over.at(-1)!) >= depth(block)) over.pop();
			over.push(block);
		}
		const said = hash([...over.map((one) => (one.kind === "header" ? one.text : title(one))), block.text].join("\0"));
		if (block.kind === "header") over.push(block);
		return ids[i] ? [{ id: ids[i], file, line: block.line, text: block.text, said }] : [];
	});
}

/** What a file says: each entry's text by its hash. The header is no statement; it stays when what is below it goes. */
export const statementsOf = (text: string) => new Map(entriesOf("", text).filter(({ text }) => !HEADER.test(text)).map(({ said, text }) => [said, text]));

export interface Addition {
	text: string;
	/** Takes the place of this entry, which is dropped as well. */
	at?: string;
	/** Else the end of the section with this heading; else the end of the file. */
	under?: string;
}

const title = (block: { text: string }) => block.text.split("\n")[0]!.replace(/^\s*#+\s*|\s*#*\s*$/g, "").toLowerCase();
const depth = (block: Block) => /^\s*(#+)/.exec(block.text)?.[1]!.length ?? (/\n\s*=/.test(block.text) ? 1 : 2);
const breaks = (gap: string) => gap.split("\n").length;

/** The file without the dropped entries and with the additions, in the line endings it had. */
export function rewrite(file: string, input: string, drop: ReadonlySet<string>, additions: readonly Addition[]): string {
	const { lead, blocks } = blocksOf(input);
	const ids = idsOf(file, blocks);
	const gone = (i: number) => ids[i] !== undefined && drop.has(ids[i]);
	const after = new Map<number, Block[]>();
	for (const { text, at, under } of additions) {
		const list = blocksOf(text.replace(/^\n+|\s+$/g, "")).blocks;
		let place = at === undefined ? -1 : ids.indexOf(at);
		const marker = place >= 0 && list.length === 1 && list[0]!.kind === "text" ? /^ *(?:[-*+]|\d+[.)]) +/.exec(blocks[place]!.text)?.[0] : undefined;
		// Plain wording that takes the place of a list item becomes one.
		if (marker) list[0] = { ...list[0]!, kind: "item", text: marker + list[0]!.text.replaceAll("\n", `\n${" ".repeat(marker.length)}`) };
		if (list[0]?.kind === "header") place = -1;
		else if (place < 0 && under !== undefined) {
			const wanted = title({ text: under });
			const start = blocks.findIndex((block) => block.kind === "heading" && title(block) === wanted);
			if (start < 0) throw new Error(`${file} has no heading "${under}"`);
			const next = blocks.findIndex((block, i) => i > start && block.kind === "heading" && depth(block) <= depth(blocks[start]!));
			place = (next < 0 ? blocks.length : next) - 1;
		} else if (place < 0) place = blocks.length - 1;
		// A header stands first in its file, whatever else is added to it.
		const others = after.get(place) ?? [];
		after.set(place, list[0]?.kind === "header" ? [...list, ...others] : [...others, ...list]);
	}
	// `from` is the place in the old file; new blocks have none.
	const out: { block: Block; from?: number }[] = (after.get(-1) ?? []).map((block) => ({ block }));
	for (const [i, block] of blocks.entries()) {
		if (!gone(i)) out.push({ block, from: i });
		out.push(...(after.get(i) ?? []).map((block) => ({ block })));
	}
	// A heading whose last entry went has nothing left to name.
	for (let i = out.length - 1; i >= 0; i--) {
		const { block, from } = out[i]!, next = out[i + 1]?.block;
		if (block.kind === "heading" && from !== undefined && ids[from + 1] !== undefined && (!next || (next.kind === "heading" && depth(next) <= depth(block)))) out.splice(i, 1);
	}
	const gap = (i: number) => {
		const here = out[i]!, next = out[i + 1];
		if (!next) return here.from === blocks.length - 1 ? here.block.gap : "\n";
		if (here.from !== undefined && next.from !== undefined) return blocks.slice(here.from, next.from).map((block) => block.gap).reduce((a, b) => (breaks(b) > breaks(a) ? b : a));
		if (here.block.kind === "heading" && here.from !== undefined) return here.block.gap || "\n\n";
		return here.block.kind === "item" && next.block.kind === "item" ? "\n" : "\n\n";
	};
	const text = lead + out.map(({ block }, i) => block.text + gap(i)).join("");
	return input.includes("\r\n") ? text.replaceAll("\n", "\r\n") : text;
}

/** Whether anything but a header and headings is left. */
export const hasEntries = (text: string) => blocksOf(text).blocks.some((block) => isEntry(block) && block.kind !== "header");

const plain = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
export const mentions = (text: string, words: readonly string[]) => words.some((word) => plain(text).includes(plain(word)));

/** Prose reduced to its letters and digits, to find one passage in another. */
export const letters = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** The sentences of a text by their letters. Very short ones say too little to count as a repeat; code and headers are no sentences. */
export function sentencesOf(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const block of blocksOf(text).blocks) {
		if (block.kind !== "item" && block.kind !== "text" && block.kind !== "table") continue;
		const prose = block.text.replace(/^ *(`{3,}|~{3,})[\s\S]*?(?:^ *\1.*$|$(?![\s\S]))/gm, "");
		for (const part of prose.split(/\n(?=\s*(?:[-*+]|\d+[.)])\s)|\n(?=\s*\|)|(?<=[.!?])\s+|(?<=[。！？；])/)) {
			const sentence = part.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\s+/g, " ").trim(), key = letters(sentence);
			if (key.length >= (/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(key) ? 6 : 10)) out.set(key, sentence);
		}
	}
	return out;
}

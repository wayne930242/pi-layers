import { existsSync } from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import type { Doc, Level } from "./desk.ts";
import { expandHome, under } from "./disk.ts";
import { entriesOf, sentencesOf } from "./entries.ts";

// The checks in code, on the final state of the whole edit.

export type After = ReadonlyMap<Doc, string | undefined>;

/** What one session loads: its levels, and the file the edit adds to one of them. */
export interface SessionView {
	name: string;
	docs: Doc[];
}

export const textAfter = (doc: Doc, after: After) => (after.has(doc) ? after.get(doc) : doc.text);

/** Sentences that stand twice in what one session loads: those the edit adds, and those that were there. */
export function repeats(views: readonly SessionView[], after: After, added: readonly string[]): { blocking: string[]; others: string[] } {
	const mine = new Set(added.flatMap((text) => entriesOf("", text).flatMap((entry) => [...sentencesOf(entry.text).keys()])));
	const blocking = new Set<string>(), others = new Set<string>();
	for (const view of views) {
		const places = new Map<string, { sentence: string; at: string[] }>();
		for (const doc of new Set(view.docs)) {
			for (const entry of entriesOf(doc.file, textAfter(doc, after) ?? "")) {
				for (const [key, sentence] of sentencesOf(entry.text)) {
					const known = places.get(key) ?? { sentence, at: [] };
					known.at.push(`${entry.file}:${entry.line}`);
					places.set(key, known);
				}
			}
		}
		for (const [key, { sentence, at }] of places) if (at.length > 1) (mine.has(key) ? blocking : others).add(`${JSON.stringify(sentence)} in ${at.join(" and ")}`);
	}
	return { blocking: [...blocking], others: [...others] };
}

const FILE = /^(?:\.{1,2}\/|~\/|\/)?[\w@.+-]+(?:\/[\w@.+-]+)*\/?$/;
const KNOWN = new Set([".md", ".mdc", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json", ".jsonc", ".py", ".sh", ".go", ".rs", ".yml", ".yaml", ".toml", ".sql", ".css", ".html", ".txt"]);

/** The files and links a text names: every Markdown link, and code spans that can only be a path. */
export function references(text: string): string[] {
	const links = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)].map(([, target]) => target!).filter((target) => !/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(target)).map((target) => decodeURI(target.replace(/[#?].*$/, "")));
	const spans = [...text.replace(/^ *(`{3,}|~{3,})[\s\S]*?^ *\1.*$/gm, "").matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)].map(([, span]) => span!.trim().replace(/:\d+(?:-\d+)?$/, "")).filter((span) => {
		if (!FILE.test(span) || /^[\w-]+\.(?:com|org|net|dev|io|ai|app)\//.test(span)) return false;
		// `/layers` is a command, not a path.
		return /^(?:\.{1,2}|~)\/|^\/[^/]+\/./.test(span) || KNOWN.has(extname(span)) || (span.includes("/") && span.endsWith("/"));
	});
	return [...new Set([...links, ...spans])].filter(Boolean);
}

/** The names in a text that lead nowhere in the version it lands on. */
export function deadReferences(text: string, doc: Doc, level: Level, after: After): string[] {
	const { repo } = doc, committed = doc.write === "commit" && repo?.trees !== undefined;
	const files = committed ? new Set(repo.files.keys()) : undefined;
	if (committed) for (const [other, text] of after) if (other.repo === repo) files![text === undefined ? "delete" : "add"](relative(repo.root, other.key).split(sep).join("/"));
	const there = (path: string) => {
		if (!files || !under(path, repo!.root)) return existsSync(path) || [...after].some(([other, text]) => other.key === path && text !== undefined);
		const name = relative(repo!.root, path).split(sep).join("/");
		if (!name || files.has(name)) return true;
		const parent = [...repo!.files].find(([file, mode]) => mode === "160000" && (name === file || name.startsWith(`${file}/`)));
		return parent ? existsSync(path) : [...files].some((file) => file.startsWith(`${name}/`));
	};
	return references(text).filter((name) => {
		if (/^[~/]/.test(name)) return !existsSync(expandHome(name));
		const path = name.replace(/\/$/, "");
		if ([dirname(doc.key), level.dir, repo?.root].some((dir) => dir !== undefined && there(join(dir, path)))) return false;
		// A bare file name may speak of a file of that name wherever it is.
		return path.includes("/") || !files || ![...files].some((file) => file.endsWith(`/${path}`));
	});
}

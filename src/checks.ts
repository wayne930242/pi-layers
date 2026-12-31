import { existsSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import type { Doc, Level } from "./desk.ts";
import { runGit } from "./base-tree.ts";
import { nested, passes, USER } from "./desk.ts";
import { expandHome, physical, under } from "./disk.ts";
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
export function repeats(views: readonly SessionView[], after: After, added: readonly string[], waiting: ReadonlySet<string> = new Set()): { blocking: string[]; others: string[] } {
	const mine = new Set(added.flatMap((text) => entriesOf("", text).flatMap((entry) => [...sentencesOf(entry.text).keys()])));
	const blocking = new Set<string>(), others = new Set<string>();
	for (const view of views) {
		const places = new Map<string, { sentence: string; at: string[] }>();
		for (const doc of new Set(view.docs)) {
			for (const entry of entriesOf(doc.file, textAfter(doc, after) ?? "")) {
				if (waiting.has(entry.id)) continue; // it goes once the wording that replaces it has landed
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

/** A name as it was before `encodeURI`; one that never was encoded stays. */
export const decoded = (name: string) => {
	try {
		return decodeURI(name);
	} catch {
		return name;
	}
};

const FILE = /^(?:\.{1,2}\/|~\/|\/)?[\w@.+-]+(?:\/[\w@.+-]+)*\/?$/;
const KNOWN = new Set([".md", ".mdc", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx", ".json", ".jsonc", ".py", ".sh", ".go", ".rs", ".yml", ".yaml", ".toml", ".sql", ".css", ".html", ".txt"]);

/** The files and links a text names: every Markdown link, and code spans that can only be a path. */
export function references(text: string): string[] {
	const links = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?[^)]*\)/g)].map(([, target]) => target!).filter((target) => !/^(?:[a-z][a-z\d+.-]*:|#|\/\/)/i.test(target)).map((target) => decoded(target.replace(/[#?].*$/, "")));
	const spans = [...text.replace(/^ *(`{3,}|~{3,})[\s\S]*?^ *\1.*$/gm, "").matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)].map(([, span]) => span!.trim().replace(/:\d+(?:-\d+)?$/, "")).filter((span) => {
		if (!FILE.test(span) || /^[\w-]+\.(?:com|org|net|dev|io|ai|app)\//.test(span)) return false;
		// `/layers` is a command, not a path.
		return /^(?:\.{1,2}|~)\/|^\/[^/]+\/./.test(span) || KNOWN.has(extname(span)) || (span.includes("/") && span.endsWith("/"));
	});
	return [...new Set([...links, ...spans])].filter(Boolean);
}

/** The names in a text that lead nowhere in the version it lands on. A name an entry it replaces had already is no fault of this edit. */
export async function deadReferences(text: string, doc: Doc, level: Level, after: After, replaced: readonly string[], signal: AbortSignal): Promise<string[]> {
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
	const old = new Set(replaced.flatMap(references)), dirs = [...new Set([dirname(doc.key), level.dir, repo?.root])].filter((dir) => dir !== undefined);
	const dead = references(text).filter((name) => {
		if (old.has(name)) return false;
		if (/^[~/]/.test(name)) return !existsSync(expandHome(name));
		// The user's own instructions speak of files that each project has or not.
		if (level.name === USER) return false;
		const path = name.replace(/\/$/, "");
		if (dirs.some((dir) => there(join(dir, path)))) return false;
		// A bare file name may speak of a file of that name wherever it is.
		return path.includes("/") || !files || ![...files].some((file) => file.endsWith(`/${path}`));
	});
	if (!dead.length || !repo || !doc.write) return dead;
	const places = new Map<string, string[]>(), found = new Set<string>();
	for (const name of dead) {
		const paths: string[] = [];
		for (const path of isAbsolute(name) || name.startsWith("~") ? [] : dirs.map((dir) => join(dir, name.replace(/\/$/, "")))) {
			// Behind a link, the place it leads to counts.
			const link = committed ? passes(repo, path, /^120000$/) : undefined;
			if (link) await repo.trees!.include([link]);
			const real = link ? await repo.trees!.base.real(path) : committed ? path : physical(path);
			if (real === undefined ? existsSync(path) : there(real)) found.add(name);
			// Git takes no path in a submodule for this question, and then answers for none of them.
			else if (real !== undefined && real !== repo.root && under(real, repo.root) && !nested(repo, real)) paths.push(relative(repo.root, real).split(sep).join("/") + (name.endsWith("/") ? "/" : ""));
		}
		places.set(name, paths);
	}
	// What the repository ignores, such as a build folder, is never in a version and still real.
	if (repo.reason?.endsWith("not trusted")) return dead.filter((name) => !found.has(name));
	const ignored = new Set((await runGit(repo.root, signal, ["check-ignore", "-z", "--stdin"], { input: [...places.values()].flat().map((path) => `${path}\0`).join(""), pathspecs: true, answers: [1, 128] })).out.split("\0"));
	return dead.filter((name) => !found.has(name) && !places.get(name)!.some((path) => ignored.has(path)));
}

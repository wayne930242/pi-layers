import { existsSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { budgetOf, sizeOf } from "./budget.ts";
import { decoded } from "./checks.ts";
import { type Desk, type Doc, type Level, type Repo, type Target, tilde, USER } from "./desk.ts";
import { expandHome, physical } from "./disk.ts";
import { type Entry, entriesOf, mentions, sentencesOf } from "./entries.ts";
import { NEXT } from "./next.ts";

// `look`: what every level says on a matter. `apply` runs the same search again, so an answer always meets the text it was given for.

export const LIMIT = 8 * 1024;
export const OWED = "Removes";
const ENTRY_ID = /^[0-9a-f]{8}(?:-\d+)?$/;

export interface Match extends Entry {
	doc: Doc;
	/** An edit on `agents/next` that did not merge with the base: what it added, or removed. */
	open?: "added" | "removed";
}

export interface Owed extends Match {
	commit: string;
	landed: boolean;
}

export interface Query {
	/** What the edit is to say; an entry that already says a sentence of it matches as well. */
	statement?: string;
	words: string[];
	level?: string;
	target: Target;
}

export interface Found {
	levels: Level[];
	chosen?: Level;
	/** The repositories below the chosen level. */
	repos: Repo[];
	matches: Match[];
	owed: Owed[];
}

const between = (from: string, to: string) => encodeURI(relative(from, to).split(sep).join("/")) || ".";

/** `Removes: <repository> <file> <entry id>`; the repository as seen from the one that holds the commit, and of a user file only its name, so that no local path is published. */
export function owedTrailer(holder: Repo, match: Match, user: Level): string {
	const { doc, id } = match, { repo, key } = doc;
	const own = !repo || user.loads.some((load) => load.doc === doc), path = own ? basename(key) : relative(repo.root, key).split(sep).join("/");
	const published = entriesOf(path, doc.text)[entriesOf(doc.file, doc.text).findIndex((entry) => entry.id === id)]!.id;
	return `${OWED}: ${own ? USER : between(holder.logical, repo.logical)} ${encodeURI(path)} ${published}`;
}

/** The entry a trailer names. Its id there is made from the path in the repository alone, since the name of a repository differs between checkouts and sessions. */
const named = (doc: Doc | undefined, path: string, id: string) => {
	const at = doc ? entriesOf(path, doc.text).findIndex((entry) => entry.id === id) : -1;
	return at < 0 ? undefined : entriesOf(doc!.file, doc!.text)[at];
};

/** Whether a commit's wording has landed, itself or in a later commit of the branch that holds it or replaced it; undefined when a later one took it, or a part of it, back. */
async function hasLanded({ next, ref, tip }: Repo, commit: string): Promise<boolean | undefined> {
	if (await next.landed(commit, tip!.base)) return true;
	// The header of a rule is no wording: it stays when a statement below it goes.
	const said = (text: string) => entriesOf("", text).map((entry) => entry.text).filter((entry) => !entry.startsWith("---\n"));
	const change = async (at: string) => {
		const files = await next.changed(at), before = new Set(files.flatMap((file) => said(file.before))), after = new Set(files.flatMap((file) => said(file.after)));
		return { gone: (text: string) => before.has(text) && !after.has(text), added: [...after].filter((text) => !before.has(text)) };
	};
	const later = await next.after(commit, ref);
	let wording = (await change(commit)).added;
	for (const at of later) {
		const { gone, added } = await change(at);
		if (!wording.some(gone)) continue;
		// Some of it went. What came in its place, if anything, speaks for it from here on.
		if (!added.length) return undefined;
		wording = [...wording.filter((text) => !gone(text)), ...added];
	}
	for (const at of later) if (await next.landed(at, tip!.base)) return true;
	return false;
}

async function owedOf(desk: Desk, repos: Repo[], user: Level): Promise<Owed[]> {
	const out = new Map<string, Owed>(), settled = new Map<string, Promise<boolean | undefined>>();
	const landed = (holder: Repo, commit: string) => settled.get(commit) ?? settled.set(commit, hasLanded(holder, commit)).get(commit)!;
	for (const holder of repos) {
		if (!holder.tip) continue;
		for (const { commit, values } of await holder.next.trailers(OWED, holder.ref)) {
			for (const value of values) {
				const [place, path, id] = value.split(" ").map(decoded);
				// Others may use a trailer of this name for something else.
				if (!place || !path || !id || !ENTRY_ID.test(id)) continue;
				let doc: Doc | undefined;
				if (place === USER) doc = user.loads.find(({ doc }) => basename(doc.key) === path && named(doc, path, id))?.doc;
				else {
					const logical = resolve(holder.logical, place);
					if (!desk.repos.has(logical) && !existsSync(join(logical, ".git"))) continue;
					doc = await desk.at(await desk.repo(logical), path);
				}
				const entry = named(doc, path, id);
				if (!entry || out.has(entry.id)) continue;
				const state = await landed(holder, commit);
				if (state !== undefined) out.set(entry.id, { ...entry, doc: doc!, commit, landed: state });
			}
		}
	}
	return [...out.values()];
}

/** Edits of `agents/next` in files the base changed as well, against the base's text. */
async function openEdits(desk: Desk, repo: Repo): Promise<Match[]> {
	const out: Match[] = [];
	for (const { path, fork, branch } of repo.tip?.conflicts ?? []) {
		const doc = await desk.at(repo, path) ?? await desk.heir(repo, path) ?? await desk.place(join(repo.root, path), repo);
		// The base may have the file under another name now, so what stands is what that one says.
		const [was, mine, now] = [fork, branch, doc.text].map((text) => entriesOf(doc.file, text)) as [Entry[], Entry[], Entry[]];
		const has = (list: Entry[], id: string) => list.some((entry) => entry.id === id);
		out.push(...mine.filter(({ id }) => !has(was, id) && !has(now, id)).map((entry) => ({ ...entry, doc, open: "added" as const })));
		out.push(...now.filter(({ id }) => has(was, id) && !has(mine, id)).map((entry) => ({ ...entry, doc, open: "removed" as const })));
	}
	return out;
}

export async function search(desk: Desk, { words, level, statement = "" }: Query): Promise<Found> {
	let levels = await desk.chain(desk.options.cwd), chosen: Level | undefined;
	if (level !== undefined) {
		const dir = level === USER ? undefined : physical(resolve(desk.options.cwd, expandHome(level)));
		const pick = () => levels.find((one) => (dir ? one.dir === dir || one.logical === dir : one.name === USER));
		chosen = pick();
		if (!chosen && dir && existsSync(dir)) {
			levels = await desk.chain(dir, dir);
			chosen = pick();
		}
		if (!chosen) throw new Error(`no level "${level}"; name a folder, or one of: ${levels.map((one) => one.name).join(", ")}${desk.skipped.length ? `. Left out: ${desk.skipped.join("; ")}` : ""}`);
	}
	const docs = new Set(levels.flatMap((one) => one.loads.map(({ doc }) => doc)));
	const repos = chosen ? await desk.below(chosen) : [];
	if (chosen?.repo?.trees && desk.options.target === "next") for (const doc of await desk.within(chosen.repo, chosen.dir)) docs.add(doc);
	for (const repo of repos) for (const doc of await desk.within(repo)) docs.add(doc);
	const known = [...new Set([...levels.flatMap((one) => one.repo ?? []), ...repos, ...[...docs].flatMap((doc) => doc.repo ?? [])])];
	const said = sentencesOf(statement), same = (text: string) => said.size > 0 && [...sentencesOf(text).keys()].some((key) => said.has(key));
	const matches = new Map<string, Match>();
	const next = desk.options.target === "next";
	for (const repo of next ? known : []) for (const match of await openEdits(desk, repo)) matches.set(match.id, match);
	for (const doc of docs) for (const entry of entriesOf(doc.file, doc.text)) if (!matches.has(entry.id) && (mentions(entry.text, words) || same(entry.text))) matches.set(entry.id, { ...entry, doc });
	return { levels, chosen, repos, matches: [...matches.values()], owed: next ? await owedOf(desk, known, levels[0]!) : [] };
}

const place = (match: Match) => `[${match.id}] ${match.file}:${match.line}`;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The answer to the agent, and whether it shows every entry. */
export function describeFound(desk: Desk, query: Query, { levels, chosen, repos, matches, owed }: Found): { text: string; complete: boolean } {
	const read = new Set([...levels.flatMap((level) => level.repo ?? []), ...repos]);
	const head = [
		`Target ${query.target}. Read:`,
		...(query.target === "branch" ? [`  the version a session in ${tilde(desk.checkout ?? desk.options.cwd)} reads; the edit is written there`] : [...read].map((repo) => {
			if (!repo.tip) return `  disk: ${repo.reason}`;
			const { on, state, conflicts, diverged } = repo.tip;
			return `  ${tilde(repo.logical)} at ${on.slice(0, 7)} (${state === "open" ? `${NEXT}, not landed` : repo.ref})${conflicts.length ? `; ${conflicts.length} files did not merge with ${repo.ref}, settle their open edits in one apply` : ""}${diverged ? `; local and remote ${NEXT} have diverged, bring them together first` : ""}`;
		})),
		...(read.size || query.target === "branch" ? [] : ["  the user level only"]),
		"",
		"Levels, always-loaded bytes / budget:",
		...levels.map((level) => `  ${level.name}: ${sizeOf(level)} / ${budgetOf(desk, level)}${level === chosen ? " (chosen)" : ""}`),
		...(desk.skipped.length ? ["", "Not searched on a base:", ...new Set(desk.skipped.map((line) => `  ${line}`))] : []),
	];
	const notes = { added: "open edit, not in the text: keep adds it", removed: `${NEXT} removed it, the base still has it` };
	const landed = owed.filter((one) => one.landed), waiting = owed.length - landed.length;
	const due = (match: Match) => landed.some(({ id }) => id === match.id);
	const body = matches.map((match) => `${place(match)}${match.open ? ` (${notes[match.open]})` : due(match) ? " (its removal is owed, the new wording has landed)" : ""}\n${match.text}`);
	const debts = landed.filter((one) => !matches.some((match) => match.id === one.id));
	const tail = [
		...(debts.length ? ["", "Removals still owed (their new wording has landed; answer remove, no text needed):", ...debts.map((one) => `${place(one)}\n${one.text}`)] : []),
		...(waiting ? ["", `${plural(waiting, "removal waits", "removals wait")} for the new wording to land.`] : []),
		"",
		chosen ? "Now apply: the new wording and one answer per entry (keep, merge, replace, remove)." : "Now look again with the lowest level that covers every place the statement holds.",
		"Forms, cheapest first: a check in the tool concerned, stream, rule (with paths), skill, sentence.",
	];
	const text = [...head, "", `Entries (${matches.length}):`, ...body, ...tail].join("\n");
	if (Buffer.byteLength(text) <= LIMIT) return { text, complete: true };
	const counts = new Map<string, number>();
	for (const { file } of [...matches, ...debts]) counts.set(file, (counts.get(file) ?? 0) + 1);
	const files = [...counts].sort((a, b) => b[1] - a[1]).map(([file, count]) => `  ${file}: ${count}`);
	const short = [...head, "", `${plural(matches.length, "entry holds", "entries hold")} these words, more than fit. Look again with narrower words.`, ...files].join("\n");
	return { text: Buffer.byteLength(short) <= LIMIT ? short : `${Buffer.from(short).subarray(0, LIMIT - 8).toString("utf8").replace(/�+$/, "")}\n...`, complete: false };
}

export const levelOf = (found: Found, doc: Doc) => found.levels.find((level) => level.loads.some((load) => load.doc === doc));

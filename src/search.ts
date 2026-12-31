import { existsSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { budgetOf, sizeOf } from "./budget.ts";
import { decoded } from "./checks.ts";
import { type Desk, type Doc, type Level, type Repo, type Target, tilde, USER } from "./desk.ts";
import { expandHome, physical } from "./disk.ts";
import { type Entry, entriesOf, mentions, sentencesOf, statementsOf } from "./entries.ts";
import { NEXT } from "./next.ts";

// `look`: what every level says on a matter. `apply` runs the same search again, so an answer always meets the text it was given for.

export const LIMIT = 8 * 1024;
export const OWED = "Removes";
const ENTRY_ID = /^[0-9a-f]{8}(?:-\d+)?$/, WORDING = /^.+#[0-9a-f]{8}$/;
/** A path as the tool writes it; Git stops at one that leads out of the repository. */
const clean = (path: string) => !path.includes("\0") && path.split("/").every((part) => part && part !== "." && part !== "..");
/** The two parts of `<file>#<hash>`. */
export const parted = (one: string) => ({ path: one.slice(0, -9), hash: one.slice(-8) });
export const slashes = (repo: Repo, doc: Doc) => relative(repo.root, doc.key).split(sep).join("/");

export interface Match extends Entry {
	doc: Doc;
	/** An edit on `agents/next` that did not merge with the base: what it added, or removed. */
	open?: "added" | "removed";
}

export interface Owed extends Match {
	/** The repository the new wording goes to. */
	holder: Repo;
	/** What has to stand in its base before the entry may go: `<file>#<hash of the statement>` each. */
	wording: string[];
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

/** `Removes: <repository> <file> <entry id> <file>#<hash>...`; the repository as seen from the one that holds the commit, and of a user file only its name, so that no local path is published. The rest names the wording it waits for. */
export function owedTrailer(holder: Repo, match: Match, user: Level, wording: readonly string[]): string {
	const { doc, id } = match, { repo, key } = doc;
	const own = !repo || user.loads.some((load) => load.doc === doc), path = own ? basename(key) : slashes(repo, doc);
	const published = entriesOf(path, doc.text)[entriesOf(doc.file, doc.text).findIndex((entry) => entry.id === id)]!.id;
	return `${OWED}: ${own ? USER : between(holder.logical, repo.logical)} ${encodeURI(path)} ${published} ${wording.map(encodeURI).join(" ")}`;
}

/** The entry a trailer names. Its id there is made from the path in the repository alone, since the name of a repository differs between checkouts and sessions. */
const named = (doc: Doc | undefined, path: string, id: string) => {
	const at = doc ? entriesOf(path, doc.text).findIndex((entry) => entry.id === id) : -1;
	return at < 0 ? undefined : entriesOf(doc!.file, doc!.text)[at];
};

/** Whether wording stands in the base: false while a part of it is on `agents/next` only, undefined when a part of it is on neither. Only what the files say now counts, however it got there. */
async function hasLanded(desk: Desk, holder: Repo, wording: readonly string[], base: (path: string) => Promise<string>): Promise<boolean | undefined> {
	let landed = true;
	for (const one of wording) {
		const { path, hash } = parted(one), doc = await desk.at(holder, path) ?? await desk.heir(holder, path);
		if (doc && statementsOf(doc.text).has(hash)) landed &&= statementsOf(await base(slashes(holder, doc))).has(hash);
		// An edit that did not merge with the base is in none of the files yet.
		else if (holder.tip!.conflicts.some(({ branch }) => statementsOf(branch).has(hash))) landed = false;
		else return undefined;
	}
	return landed;
}

async function owedOf(desk: Desk, repos: Repo[], user: Level): Promise<Owed[]> {
	const out = new Map<string, Owed>();
	for (const holder of repos) {
		if (!holder.tip) continue;
		const { next, tip } = holder, texts = new Map<string, Promise<string>>(), settled = new Map<string, Promise<boolean | undefined>>();
		const base = (path: string) => texts.get(path) ?? texts.set(path, next.text(tip.base, path)).get(path)!;
		const landed = (key: string, wording: string[]) => settled.get(key) ?? settled.set(key, hasLanded(desk, holder, wording, base)).get(key)!;
		for (const value of await next.trailers(OWED, holder.ref)) {
			const [place, path, id, ...wording] = value.split(" ").map(decoded);
			// Others may use a trailer of this name for something else.
			if (!place || !path || !id || !ENTRY_ID.test(id) || !wording.length || !clean(path) || !wording.every((one) => WORDING.test(one) && clean(parted(one).path))) continue;
			let doc: Doc | undefined;
			if (place === USER) doc = user.loads.find(({ doc }) => basename(doc.key) === path && named(doc, path, id))?.doc;
			else {
				const logical = resolve(holder.logical, place);
				if (!desk.repos.has(logical) && !existsSync(join(logical, ".git"))) continue;
				doc = await desk.at(await desk.repo(logical), path);
			}
			const entry = named(doc, path, id);
			// Of several edits that moved it, one whose wording still has to land is enough to wait.
			if (!entry || out.get(entry.id)?.landed === false) continue;
			const state = await landed(wording.join(" "), wording);
			if (state !== undefined) out.set(entry.id, { ...entry, doc: doc!, holder, wording, landed: state });
		}
	}
	// Wording that is itself owed, such as a statement that went up and came back down, is no reason to take its copies away.
	const all = [...out.values()], owed = new Set(all.map(({ doc, said }) => `${doc.repo?.root}\0${doc.repo ? slashes(doc.repo, doc) : ""}#${said}`));
	return all.filter(({ landed, holder, wording }) => !landed || !wording.some((one) => owed.has(`${holder.root}\0${one}`)));
}

/** Whether an entry, with the header and the headings it stands under, is in its repository's base. */
export async function inBase({ doc, open, said }: Match): Promise<boolean> {
	const repo = doc.repo!;
	return open !== "added" && entriesOf("", await repo.next.text(repo.tip!.base, slashes(repo, doc))).some((entry) => entry.said === said);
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
		if (!chosen) throw new Error(`no level "${level}"; name a folder, or one of: ${levels.map((one) => one.name).join(", ")}${desk.skipped.length ? `. Left out: ${desk.skipped.join("; ")}${desk.trusting ? `. ${desk.trusting}` : ""}` : ""}`);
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
		...(desk.skipped.length ? ["", "Not searched on a base:", ...new Set(desk.skipped.map((line) => `  ${line}`)), ...(desk.trusting ? [`  ${desk.trusting}`] : [])] : []),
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

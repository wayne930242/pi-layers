import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { budgetOf, sizeOf } from "./budget.ts";
import { deadReferences, repeats, type SessionView, textAfter } from "./checks.ts";
import { cost, type Desk, type Doc, kindOf, type Level, type Repo, tilde, USER } from "./desk.ts";
import { type Addition, entriesOf, hasEntries, letters, mentions, rewrite, sentencesOf, statementsOf } from "./entries.ts";
import { type Change, NEXT } from "./next.ts";
import { type Ask, describeFinding, type Finding, freshReading } from "./reader.ts";
import { replaceFile } from "./replace.ts";
import { type Found, inBase, type Match, owedTrailer, parted, type Query, search, slashes } from "./search.ts";

// `apply`: one edit as a whole. Everything is checked on the final state first; then every commit is prepared; then the files and refs move, the new wording before what it replaces.

export type Form = "sentence" | "rule" | "stream" | "skill";

export interface Answer {
	id: string;
	answer: "keep" | "merge" | "replace" | "remove";
	reason?: string;
}

export interface Edit {
	text?: string;
	form: Form;
	/** The name of a rule or skill, without folder and extension. */
	file?: string;
	paths?: string[];
	/** The heading a new sentence goes under. */
	under?: string;
	/** For the commit message. */
	reason: string;
	answers: Answer[];
}

/** Runs the samples of a stream rule; undefined when no extension does. */
export type Samples = (path: string, text: string) => Promise<string[] | undefined>;

export interface Means {
	ask: Ask;
	samples: Samples;
	/** What the user wrote in this session, to keep it out of the commit message. */
	said: () => string[];
	today?: string;
}

/** An edit that was sent back. Nothing was written. */
export class Refusal extends Error {
	readonly findings: Finding[] | undefined;
	constructor(message: string, findings?: Finding[]) {
		super(message);
		this.findings = findings;
	}
}

const list = (lines: Iterable<string>) => [...lines].map((line) => `\n- ${line}`).join("");

/** The commit is public, the conversation is not. */
function neutral(reason: string, said: readonly string[]): string {
	const text = reason.trim();
	if (!text) throw new Refusal("give a reason for the commit message, in neutral words");
	const local = /(?:^|[\s"'`(<])((?:~|\/(?:Users|home|private|Volumes))\/\S*|[A-Za-z]:\\\S*)/.exec(text)?.[1];
	if (local) throw new Refusal(`the reason names a path of this computer (${local}); others can read the commit, so leave it out`);
	const spoken = said.map(letters).join("\0");
	for (const [key, sentence] of sentencesOf(text)) if (spoken.includes(key)) throw new Refusal(`the reason quotes the conversation (${JSON.stringify(sentence)}); others can read the commit, so say it in neutral words`);
	return text;
}

function answered(found: Found, answers: readonly Answer[]): Map<string, Answer> {
	const given = new Map(answers.map((answer) => [answer.id, answer]));
	const twice = answers.filter((answer) => given.get(answer.id)!.answer !== answer.answer);
	if (twice.length) throw new Refusal(`two different answers for: ${twice.map(({ id }) => id).join(", ")}`);
	const all = [...found.matches, ...found.owed];
	const gone = answers.filter(({ id }) => !all.some((match) => match.id === id));
	const missing = found.matches.filter(({ id }) => !given.has(id));
	if (gone.length || missing.length) {
		throw new Refusal([
			...(missing.length ? [`no answer for:${list(missing.map(({ id, file, line, text }) => `[${id}] ${file}:${line} ${JSON.stringify(text.slice(0, 200))}`))}`] : []),
			...(gone.length ? [`not there, or with another text by now: ${gone.map(({ id }) => id).join(", ")}`] : []),
			"look again and answer every entry",
		].join("\n"));
	}
	const bare = answers.filter(({ answer, reason }) => answer !== "keep" && !reason?.trim());
	if (bare.length) throw new Refusal(`merge, replace and remove need a reason: ${bare.map(({ id }) => id).join(", ")}`);
	const early = found.owed.filter(({ id, landed }) => !landed && given.has(id) && given.get(id)!.answer !== "keep");
	if (early.length) throw new Refusal(`the new wording has not landed yet, so its old copy stays: ${early.map(({ id }) => id).join(", ")}`);
	return given;
}

interface Place {
	doc: Doc;
	level: Level;
	addition: Addition;
	skill?: boolean;
}

/** The file and the place the new wording goes to. */
async function placeOf(desk: Desk, level: Level, edit: Edit, text: string, dropped: readonly Match[]): Promise<Place> {
	const { form, file, paths, under } = edit;
	const at = (doc: Doc) => dropped.find((match) => match.doc === doc && !match.open)?.id;
	if (form === "sentence") {
		if (paths?.length || file) throw new Refusal('"file" and "paths" belong to a rule');
		const replaced = dropped.find(({ doc, open }) => !open && level.loads.some((load) => load.doc === doc && load.kind === "always" && !load.here));
		// A generated user file takes new wording in its first source only.
		const doc = under === undefined && replaced && level.name !== USER ? replaced.doc : level.context;
		return { doc, level, addition: { text, at: under === undefined ? at(doc) : undefined, under } };
	}
	if (!file || !/^[\w.-]+$/.test(file) || file.startsWith(".")) throw new Refusal(`a ${form} needs "file", its name without folder and extension`);
	const dir = form === "skill" ? level.skillDir : level.ruleDir;
	if (level.name === USER || !dir) throw new Refusal(`${level.name} has no folder for a ${form}; choose a level that has one, or another form`);
	const path = form === "skill" ? join(dir, file, "SKILL.md") : join(dir, `${file.replace(/\.md$/, "")}.md`);
	const doc = await desk.place(path, level.repo), known = level.loads.some((load) => load.doc === doc) ? doc : undefined;
	if (form !== "skill" && !known && doc.text) throw new Refusal(`${doc.file} exists and is not loaded as a rule of ${level.name}; choose another name`);
	if (form === "skill") {
		const taken = desk.options.target === "branch" ? doc.disk !== undefined : doc.repo?.files.has(slashes(doc.repo, doc));
		if (taken) throw new Refusal(`the skill ${file} exists; change it as the project changes its skills`);
		if (!/^---\n(?=[\s\S]*?^name:\s*\S)(?=[\s\S]*?^description:\s*\S)[\s\S]*?\n---\n/m.test(text)) throw new Refusal("a skill needs a header with name and description");
		return { doc, level, addition: { text }, skill: true };
	}
	if (form === "stream") {
		if (kindOf(text) !== "stream") throw new Refusal('a stream rule needs a header with "condition"');
		const left = known ? entriesOf(doc.file, doc.text).filter(({ id }) => !dropped.some((match) => match.id === id)) : [];
		if (left.length) throw new Refusal(`${doc.file} exists; a stream rule is replaced whole, so its other entries need an answer other than keep: ${left.map(({ id }) => id).join(", ")}`);
		return { doc, level, addition: { text } };
	}
	const kind = known ? kindOf(doc.text) : paths?.length ? "path" : undefined;
	if (kind !== "path") throw new Refusal(known ? `${doc.file} is no rule with paths` : 'a rule needs "paths"; what every session needs is a sentence');
	if (known && paths?.length) throw new Refusal(`${doc.file} exists with its own paths; leave "paths" out, or choose another name`);
	const header = known ? "" : `---\npaths:\n${paths!.map((glob) => `  - ${JSON.stringify(glob)}\n`).join("")}---\n\n`;
	return { doc, level, addition: { text: header + text, at: known && at(doc), under } };
}

/** What sessions load, one view for this one and one for each other repository with a match. */
async function viewsOf(desk: Desk, found: Found, place: Place | undefined): Promise<SessionView[]> {
	const own = new Set(found.levels.flatMap((level) => level.repo ?? []));
	const others = new Set(found.matches.flatMap(({ doc }) => (doc.repo && !own.has(doc.repo) ? [doc.repo] : [])));
	const view = (name: string, levels: Level[], more: Doc[] = []): SessionView => {
		const at = place && !place.skill && levels.some((level) => level.logical === place.level.logical) ? [place.doc] : [];
		return { name, docs: [...new Set([...levels.flatMap((level) => level.loads.map(({ doc }) => doc)), ...at, ...more])] };
	};
	const nested = (repo: Repo) => found.matches.filter(({ doc }) => doc.repo === repo).map(({ doc }) => doc);
	const views = [view(`a session in ${found.levels.at(-1)!.name}`, found.levels)], loaded = new Set(views[0]!.docs);
	// A session in a folder below loads its own file beside the levels.
	for (const doc of new Set(found.matches.map(({ doc }) => doc))) if (doc.repo && own.has(doc.repo) && !loaded.has(doc)) views.push(view(`a session at ${doc.file}`, found.levels, [doc]));
	for (const repo of others) views.push(view(`a session in ${tilde(repo.logical)}`, await desk.chain(repo.root), nested(repo)));
	return views;
}


export interface Done {
	report: string;
	commits: { repo: string; commit: string }[];
}

export async function apply(desk: Desk, query: Query, edit: Edit, means: Means): Promise<Done> {
	const { signal, target } = desk.options, reason = neutral(edit.reason, means.said());
	const found = await search(desk, query), { chosen } = found;
	if (!chosen) throw new Refusal("look with a level first");
	const given = answered(found, edit.answers);
	const all = new Map([...found.owed, ...found.matches].map((match) => [match.id, match]));
	const goes = (match: Match) => (given.get(match.id)?.answer ?? "keep") !== "keep";
	const dropped = [...all.values()].filter(goes), restored = found.matches.filter((match) => match.open === "added" && !goes(match));
	const text = edit.text?.trim();
	if (!text && !dropped.length && !restored.length) throw new Refusal("nothing to do: no new text, and every entry is kept");
	const wording = dropped.filter(({ id, open }) => open !== "added" && given.get(id)!.answer !== "remove");
	if (!text && wording.length) throw new Refusal(`merge and replace need the new text: ${wording.map(({ id }) => id).join(", ")}`);
	// Nothing takes the place of what is removed, so what stays elsewhere has to be in force already, whatever else this edit does.
	for (const kept of found.matches) {
		if (goes(kept) || !kept.doc.repo?.tip) continue;
		const lost = dropped.find(({ id, doc, open }) => open !== "added" && given.get(id)!.answer === "remove" && doc.repo !== kept.doc.repo);
		if (!lost || await inBase(kept)) continue;
		const stays = `[${lost.id}] stays for now: [${kept.id}] in ${kept.doc.file}`;
		if (kept.open === "added") throw new Refusal(`${stays} is an open edit. If it says the same, send its wording as the text and answer merge or replace for both. Else settle the open edits of that repository first, in an edit that keeps [${lost.id}], then look again with words that find both`);
		throw new Refusal(`${stays} is not in its base yet. Keep [${lost.id}] until that has landed${target === "branch" ? ' (a checkout behind its base: bring it up to date, or use target "next")' : ""}. ${text ? "If the new text says the same, answer merge or replace. " : ""}If the two have nothing to do with each other, look again with words that only the first one holds`);
	}
	const place = text ? await placeOf(desk, chosen, edit, text, dropped) : undefined;

	// The new state of every file.
	const after = new Map<Doc, string | undefined>();
	const touched = new Set([...(place ? [place.doc] : []), ...dropped.filter(({ open }) => open !== "added").map(({ doc }) => doc), ...restored.map(({ doc }) => doc)]);
	for (const doc of touched) {
		const drop = new Set(dropped.filter((match) => match.doc === doc && match.open !== "added").map(({ id }) => id));
		const additions = [...restored.filter((match) => match.doc === doc).map(({ text }) => ({ text })), ...(place?.doc === doc ? [place.addition] : [])];
		let next: string;
		try {
			next = rewrite(doc.file, doc.text, drop, additions);
		} catch (error) {
			throw new Refusal((error as Error).message);
		}
		after.set(doc, doc.rule && !hasEntries(next) ? undefined : next);
	}

	// Where the new wording still has to land, copies in other repositories wait for it.
	const later = (doc: Doc) => place?.doc.write === "commit" && doc.repo !== place.doc.repo;
	const now = [...after].filter(([doc]) => !later(doc));
	for (const [doc] of now) {
		if (doc.write) continue;
		if (target === "branch" && doc.why) throw new Refusal(`${doc.file} cannot be changed: ${doc.why}`);
		if (target === "branch") throw new Refusal(`${doc.file} is not in this checkout; target "branch" changes only its files. Keep that entry, or use target "next"`);
		throw new Refusal(`${doc.file} cannot be changed: ${doc.repo?.reason ?? doc.why ?? "it is in no repository"}`);
	}
	// An open edit that is dropped changes no file; the commit that takes the base in settles it.
	const settled = dropped.filter(({ open }) => open === "added").map(({ doc }) => doc);
	const repos = [...new Set([...now.map(([doc]) => doc), ...settled].flatMap((doc) => (doc.write === "commit" ? [doc.repo!] : [])))];
	for (const repo of repos) await writable(repo);
	const unsettled = found.matches.filter(({ open, doc }) => open && !repos.includes(doc.repo!));
	for (const { id } of unsettled) if (given.get(id)!.answer !== "keep") throw new Refusal(`[${id}] is an open edit of a repository this edit does not commit to; answer keep`);

	// Checks in code.
	const added = [...(text ? [text] : []), ...restored.map(({ text }) => text)];
	const problems: string[] = [], notes: string[] = [];
	const news = place ? [{ doc: place.doc, skill: place.skill }] : [];
	const views = await viewsOf(desk, found, place);
	for (const level of found.levels) {
		// A file the new wording goes to may have stood there without this session loading it.
		const unseen = level === chosen && place && !place.skill && !level.loads.some(({ doc }) => doc === place.doc) ? cost(place.doc.file, place.doc.text) : 0;
		const before = sizeOf(level) + unseen, size = sizeOf(level, after, level === chosen ? news : []), budget = budgetOf(desk, level);
		if (size > budget && size > before) problems.push(`${level.name} would always load ${size} bytes, over its budget of ${budget}. Take ${size - Math.max(budget, before)} bytes out of the same level in this edit, use a cheaper form, or, when nothing there can go, ask the user, who can set "budget" for ${JSON.stringify(tilde(level.logical))} in ${desk.trust.file}`);
	}
	const waiting = new Set(found.owed.filter(({ landed }) => !landed).map(({ id }) => id));
	const twice = repeats(views, after, added, waiting);
	problems.push(...twice.blocking.map((line) => `stands twice in what one session loads: ${line}`));
	notes.push(...twice.others.map((line) => `an older repeat: ${line}`));
	if (place) {
		const replaced = dropped.map(({ text }) => text);
		if (place.doc.write === "commit" && text!.includes(homedir()) && !replaced.some((old) => old.includes(homedir()))) problems.push(`names ${homedir()}, a path of this computer; others read the file, so write "~"`);
		problems.push(...(await deadReferences(text!, place.doc, chosen, after, replaced, signal)).map((name) => `names ${name}, which does not exist in the version it lands on`));
		if (edit.form === "stream") {
			const failed = await means.samples(place.doc.key, text!);
			if (!failed) problems.push("no extension here runs the samples of a stream rule, so it cannot be checked; choose another form");
			else problems.push(...failed.map((line) => `stream rule: ${line}`));
		}
	}
	if (problems.length) throw new Refusal(`the edit was refused:${list(problems)}`);

	// The fresh reader, last because it costs a model call.
	const files = new Map<string, string>();
	const show = (doc: Doc) => {
		const body = textAfter(doc, after);
		if (body === undefined || (kindOf(body) !== "always" && !after.has(doc) && !mentions(body, query.words))) return [];
		files.set(doc.file, body);
		return [doc.file];
	};
	const reading = {
		views: views.map(({ name, docs }) => ({ name, files: docs.flatMap(show) })),
		files, added,
		before: [...all.values()].filter(({ id }) => given.has(id)).map(({ id, file, text }) => ({ file, text, answer: `${given.get(id)!.answer}${given.get(id)!.reason ? `: ${given.get(id)!.reason}` : ""}` })),
	};
	if (place?.skill) show(place.doc);
	let verdict: Awaited<ReturnType<typeof freshReading>>;
	try {
		verdict = await freshReading(reading, means.ask, signal);
	} catch (error) {
		if (signal.aborted) throw error;
		throw new Refusal(`the fresh reader gave no answer, so nothing was written: ${(error as Error).message}`);
	}
	if (verdict.blocking.length) throw new Refusal(`the fresh reader found:\n${verdict.blocking.map(describeFinding).join("\n")}`, verdict.blocking);
	notes.push(...verdict.others.map((finding) => `about older text, ${describeFinding(finding).slice(2)}`));

	// Prepare every commit before anything moves.
	const date = means.today ?? new Date().toLocaleDateString("sv");
	const owed = [...all.values()].filter((match) => goes(match) && match.open !== "added" && later(match.doc));
	const holder = place?.doc.write === "commit" ? place.doc.repo : undefined, trailers: string[] = [];
	if (holder) {
		const { doc } = place!, mine = new Set(statementsOf(text!).values()), others = new Set(restored.map(({ text }) => text));
		// What stood there and stays is not of this edit; what it says in the same words again is.
		const stays = new Set(entriesOf(doc.file, doc.text).filter(({ id }) => !dropped.some((match) => match.id === id)).map(({ said }) => said));
		const news = [...statementsOf(after.get(doc)!)].filter(([hash, one]) => mine.has(one) || (!stays.has(hash) && !others.has(one))).map(([hash]) => `${slashes(holder, doc)}#${hash}`);
		const answers = new Map(dropped.filter((match) => match.doc.repo === holder && match.open !== "removed").map((match) => [match.said, given.get(match.id)!.answer] as const));
		for (const match of owed) trailers.push(owedTrailer(holder, match, found.levels[0]!, news));
		// Wording that others wait for and this edit words anew: they wait for the new one from here on. What it removes, nobody waits for.
		for (const match of found.owed) {
			const words = match.holder === holder && !goes(match) ? match.wording.map((one) => ({ one, answer: answers.get(parted(one).hash) })) : [];
			if (!words.some(({ answer }) => answer) || words.some(({ answer }) => answer === "remove")) continue;
			trailers.push(owedTrailer(holder, match, found.levels[0]!, [...words.filter(({ answer }) => !answer).map(({ one }) => one), ...news]));
		}
	}
	const order = repos.sort((a, b) => Number(b === place?.doc.repo) - Number(a === place?.doc.repo));
	const commits: { repo: Repo; commit: string }[] = [];
	for (const repo of order) {
		const changes = new Map<string, Change>();
		for (const [doc, text] of now) if (doc.repo === repo) changes.set(slashes(repo, doc), { text, mode: repo.files.get(slashes(repo, doc)) ?? "100644" });
		const subject = reason.split("\n")[0]!, short = subject.length > 60 ? `${[...subject].slice(0, 57).join("")}...` : subject;
		const message = [`docs: ${short}`, ...(reason === short ? [] : [reason]), `Date: ${date}${(repo === holder ? trailers : []).map((line) => `\n${line}`).join("")}`].join("\n\n");
		commits.push({ repo, commit: await repo.next.commit(repo.tip!.on, changes, `${message}\n`) });
	}
	const written: string[] = [];
	const disk = now.filter(([doc]) => doc.write === "disk").sort(([a], [b]) => Number(b === place?.doc) - Number(a === place?.doc));
	const saves = disk.map(([doc, text]) => ({ name: doc.file, run: () => writeDoc(doc, text) }));
	const refs = commits.map(({ repo, commit }) => ({ name: `${tilde(repo.logical)} ${NEXT} at ${commit.slice(0, 7)}`, run: async () => {
		await writable(repo);
		await repo.next.move(commit, repo.tip!.local);
	} }));
	// New wording goes first wherever it is, so a failure in between leaves a copy too many and never one too few.
	const steps = place?.doc.write === "commit" ? [...refs, ...saves] : [...saves, ...refs];
	for (const step of steps) {
		try {
			await step.run();
		} catch (error) {
			const why = ((error as { stderr?: string }).stderr || (error as Error).message).trim();
			throw new Refusal(`${step.name} was not written: ${why}\n${written.length ? `These stand:${list(written)}\nLook again and apply what is missing.` : "Nothing was written."}`);
		}
		written.push(step.name);
	}
	const report = [
		`Written:${list(written)}`,
		...(commits.length ? [`Nothing was pushed. Deliver ${NEXT} the way the project delivers any change, from a detached checkout or a branch of another name.`] : []),
		...(target === "branch" ? [`Left uncommitted in ${tilde(desk.checkout ?? desk.options.cwd)}.`] : []),
		...(owed.length ? [`Owed once this has landed (look will list them):${list(owed.map(({ id, file, line }) => `[${id}] ${file}:${line}`))}`] : []),
		...(notes.length ? [`Not part of this edit, but seen:${list(notes)}`] : []),
		...(place ? [`${chosen.name} now always loads ${sizeOf(chosen, after, news)} of ${budgetOf(desk, chosen)} bytes.`] : []),
	];
	return { report: report.join("\n"), commits: commits.map(({ repo, commit }) => ({ repo: repo.logical, commit })) };
}

async function writable(repo: Repo): Promise<void> {
	if (repo.tip!.diverged) throw new Refusal(`${tilde(repo.logical)}: the local and the remote ${NEXT} have diverged; bring them together first`);
	const at = await repo.next.checkedOut();
	if (at) throw new Refusal(`${NEXT} is checked out in ${at}; an edit would leave its reverse staged there. Switch that worktree to a detached checkout or a branch of another name`);
}

async function writeDoc(doc: Doc, text: string | undefined): Promise<void> {
	await replaceFile(doc.key, (held) => {
		if (held !== doc.disk) throw new Error(`${basename(doc.key)} changed meanwhile`);
		return text;
	});
}

import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { type Loaded, openTrees, type Trees, type View } from "./base-tree.ts";
import { leftToPi, loadsOf, names, startBases } from "./base.ts";
import { checkoutOf, logicalOf } from "./checkout.ts";
import { ancestors, physical, realDisk, under } from "./disk.ts";
import { DEFAULT_RULES, type LayerConfig, parseLayerConfig } from "./layer-config.ts";
import { parseFrontmatter } from "./markdown.ts";
import { type NextBranch, nextBranch, type Tip } from "./next.ts";
import { LAYER_FILE, layerCandidates } from "./resolver.ts";
import { markdownFiles } from "./rules.ts";
import { type Snapshot, takeSnapshot } from "./snapshot.ts";
import { isTrusted, readTrust, type TrustList } from "./trust.ts";

// What `layers_edit` works on: every level from a folder up to the user, with its files as the edit's target will have them. Opened for one call and closed after it.

export type Target = "next" | "branch";
export const USER = "user";

export interface Repo {
	root: string;
	logical: string;
	ref: string;
	/** Why nothing can be committed to its `agents/next`; its files then come from the disk. */
	reason?: string;
	next: NextBranch;
	tip?: Tip;
	trees?: Trees;
	files: Map<string, string>;
}

/** One file that holds instructions. */
export interface Doc {
	/** Its real path: links are followed. */
	key: string;
	/** Its name for ids and messages, the same from every checkout. */
	file: string;
	text: string;
	/** A file of a rule folder, which goes when its last entry does. */
	rule?: boolean;
	/** How a change is written; undefined where this edit cannot change it. */
	write?: "commit" | "disk";
	/** What the disk held when the edit was planned, where it is written to the disk. */
	disk?: string;
	/** Why this edit cannot change it, where its repository gives no reason. */
	why?: string;
	repo?: Repo;
}

export interface Load {
	doc: Doc;
	kind: "always" | "path" | "stream";
	/** Only a session in the folder itself loads it: the layer lists its context, and not this. */
	here?: true;
}

export interface Level {
	/** The folder it stands for, or `user`. */
	name: string;
	logical: string;
	dir: string;
	repo?: Repo;
	loads: Load[];
	/** Where a new sentence goes when no replaced entry gives the place. */
	context: Doc;
	ruleDir?: string;
	skillDir?: string;
	skillBytes: number;
}

export interface DeskOptions {
	cwd: string;
	trustFile: string;
	appTrusted: boolean;
	target: Target;
	signal: AbortSignal;
}

const bytes = (text: string) => Buffer.byteLength(text);
export const tilde = (path: string) => (under(path, homedir()) ? join("~", relative(homedir(), path)) : path);
const slashes = (path: string) => path.split(sep).join("/");

export function kindOf(text: string): Load["kind"] {
	const { paths, stream } = parseFrontmatter(text);
	return stream ? "stream" : paths.length ? "path" : "always";
}

/** What a file costs every session: a path rule only its pointer, a stream rule nothing. */
export function cost(file: string, text: string): number {
	const { paths, stream, body } = parseFrontmatter(text);
	return stream ? 0 : paths.length ? bytes(`- ${file} — applies when working on: ${paths.join(", ")}\n`) : bytes(body.trim());
}

export function skillCost(text: string): number {
	const header = /^---\n([\s\S]*?)\n---/.exec(text.replaceAll("\r\n", "\n"))?.[1] ?? "";
	if (/^disable-model-invocation:\s*true/m.test(header)) return 0;
	return bytes(/^description:([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(header)?.[1]!.trim() ?? "");
}

function skillFiles(dir: string, depth = 0): string[] {
	const own = join(dir, "SKILL.md");
	if (realDisk.kind(own) === "file") return [own];
	if (depth > 4) return [];
	try {
		return readdirSync(dir).filter((name) => !name.startsWith(".") && name !== "node_modules").flatMap((name) => (realDisk.kind(join(dir, name)) === "dir" ? skillFiles(join(dir, name), depth + 1) : []));
	} catch {
		return [];
	}
}

const onDisk = (path: string): Loaded | undefined => {
	const text = realDisk.read(path);
	return text === undefined ? undefined : { path, key: physical(path), ids: [], text };
};
const diskView: View = { file: async (path) => onDisk(path), markdown: async (dir) => markdownFiles(dir).flatMap((path) => onDisk(path) ?? []) };

/** The files as this session reads them: the base's text, or the branch's own. */
function sessionView({ instructions }: Snapshot): View {
	if (!instructions?.texts) return diskView;
	const { folders, context, keys, texts, rules } = instructions;
	const known = (path: string): Loaded | undefined => (texts.has(path) ? { path, key: keys.get(path)!, ids: [], text: texts.get(path)! } : undefined);
	return {
		file: async (path) => {
			if (names.includes(basename(path)) && folders.has(dirname(path))) return folders.get(dirname(path))?.path === path ? known(path) : undefined;
			return context.has(path) ? known(path) : onDisk(path);
		},
		markdown: async (dir) => {
			const files = rules?.get(dir);
			return files ? [...files].map(([path, { key, text }]) => ({ path, key, ids: [], text })) : diskView.markdown(dir);
		},
	};
}

/** The link or submodule a path of this repository passes on its way. */
export const passes = (repo: Repo | undefined, path: string, modes = /^1[26]0000$/): string | undefined => repo && ancestors(path).find((dir) => dir !== repo.root && under(dir, repo.root) && modes.test(repo.files.get(slashes(relative(repo.root, dir))) ?? ""));
/** Whether a path stands in a submodule of this repository; without a base the disk tells. */
export const nested = (repo: Repo | undefined, path: string) => {
	if (!repo || repo.trees) return passes(repo, path, /^160000$/) !== undefined;
	const at = checkoutOf(dirname(path), realDisk);
	return under(path, repo.root) && at.kind !== "none" && at.root !== repo.root;
};

export class Desk {
	readonly trust: TrustList;
	/** Repositories by the path they stand for. */
	readonly repos = new Map<string, Promise<Repo>>();
	readonly docs = new Map<string, Doc>();
	/** The names repositories have in ids and messages. */
	private readonly labels = new Map<string, string>();
	/** Places that could hold a copy and were not searched, with the reason. */
	readonly skipped: string[] = [];
	readonly options: DeskOptions;
	private session: Promise<Snapshot> | undefined;

	constructor(options: DeskOptions) {
		this.options = options;
		this.trust = readTrust(options.trustFile);
	}

	private get userDir() {
		return physical(dirname(this.options.trustFile));
	}

	/** The checkout the target `branch` writes to. */
	get checkout(): string | undefined {
		const app = checkoutOf(physical(this.options.cwd), realDisk);
		return app.kind === "none" ? undefined : app.root;
	}

	private trusts(root: string, logical: string) {
		return isTrusted(this.trust, root, logical) || (this.options.appTrusted && this.checkout === root);
	}

	repo(root: string): Promise<Repo> {
		const logical = logicalOf(root, realDisk);
		let repo = this.repos.get(logical);
		if (!repo) this.repos.set(logical, (repo = this.open(root, logical)));
		return repo;
	}

	private async open(root: string, logical: string): Promise<Repo> {
		const { signal } = this.options, ref = this.trust.base?.get(logical) ?? "origin/HEAD";
		const repo: Repo = { root, logical, ref, next: nextBranch(root, signal), files: new Map() };
		const without = (reason: string) => ({ ...repo, reason: `${tilde(logical)}: ${reason}` });
		if (!this.trusts(root, logical)) return without("not trusted");
		try {
			const tip = await repo.next.open(ref);
			if (typeof tip === "string") return without(`${tip} (${ref}); name its base in ${this.trust.file}: "base": { ${JSON.stringify(tilde(logical))}: "origin/<branch>" }`);
			const trees = await openTrees(root, tip.on, signal);
			if (typeof trees === "string") return without(trees);
			return { ...repo, tip, trees, files: await repo.next.files(tip.on) };
		} catch (error) {
			if (signal.aborted) throw error;
			const { stderr, message } = error as Error & { stderr?: string };
			return without(`Git failed (${(stderr || message).trim().split("\n")[0]!.slice(0, 160)})`);
		}
	}

	private snapshot() {
		const { cwd, trustFile, appTrusted, signal } = this.options;
		return (this.session ??= (async () => {
			const disk = takeSnapshot(cwd, { trustFile, appTrusted }), controller = new AbortController();
			signal.addEventListener("abort", () => controller.abort(), { once: true });
			return await startBases(disk, appTrusted, controller, 10_000) ?? disk;
		})());
	}

	/** A repository's name, the same from every checkout and computer: its folder, and for a submodule the way there from the outermost repository. */
	private label({ logical }: Repo): string {
		const outer = ancestors(logical).find((dir) => { const at = checkoutOf(dir, realDisk); return at.kind !== "none" && at.root === dir; }) ?? logical;
		const name = slashes(relative(dirname(outer), logical)), known = this.labels.get(name);
		if (known === undefined) this.labels.set(name, logical);
		// Two repositories side by side in other folders can share a name; the second one keeps its path.
		return known === undefined || known === logical ? name : tilde(logical);
	}

	/** Whether the target `branch` writes this file: it stands in the checkout itself, not in a submodule or behind a link out of it. */
	private mine(path: string): boolean {
		const at = checkoutOf(physical(dirname(path)), realDisk);
		return this.options.target === "branch" && at.kind !== "none" && at.root === this.checkout;
	}

	/** The one Doc of a real file, so that every place that loads it sees the same edit. */
	private async doc(file: Loaded, repo: Repo | undefined, view: View): Promise<Doc> {
		const known = this.docs.get(file.key);
		if (known) return known;
		const home = this.options.target === "next" && file.text !== undefined ? checkoutOf(dirname(file.key), realDisk) : undefined;
		let why: string | undefined;
		if (home && home.kind !== "none" && home.root !== repo?.root) {
			// A listed file can stand in a submodule or behind a link: its own repository takes the edit.
			const other = await this.repo(home.root), there = other.trees && await this.at(other, relative(home.root, file.key));
			if (there) {
				this.docs.set(file.key, there);
				return there;
			}
			why = other.reason ?? `the base of ${tilde(other.logical)} does not have it`;
		}
		const inside = repo && under(file.key, repo.root), committed = this.options.target === "next" && inside && repo.trees !== undefined && view === repo.trees.base;
		const text = file.text ?? await repo!.trees!.text(file);
		const mine = inside && this.mine(file.key);
		const doc: Doc = { key: file.key, text, file: inside ? `${this.label(repo)}/${slashes(relative(repo.root, file.key))}` : tilde(file.key), ...(inside ? { repo } : {}), ...(committed && file.text === undefined ? { write: "commit" } : mine ? { write: "disk", disk: realDisk.read(file.key) } : why ? { why } : {}) };
		this.docs.set(file.key, doc);
		return doc;
	}

	/** Every level of a folder, the outermost first; the user level comes before them. */
	async chain(cwd: string, keep?: string): Promise<Level[]> {
		const here = physical(cwd), physicalChain = new Set(ancestors(here)), levels: Level[] = [], seen = new Set<string>(), roots = new Map<string, string>(), loaded = new Set<string>();
		const session = this.options.target === "branch" ? await this.snapshot() : undefined;
		for (const at of layerCandidates(here).reverse()) {
			const place = checkoutOf(at, realDisk), logical = logicalOf(at, realDisk);
			if (at === this.userDir || seen.has(logical)) continue;
			seen.add(logical);
			const repo = place.kind === "none" ? undefined : await this.repo(place.root);
			if (repo?.reason?.endsWith("not trusted") && !isTrusted(this.trust, at, logical)) {
				this.skipped.push(`${repo.reason}, not searched`);
				continue;
			}
			let dir = at;
			if (repo && place.kind !== "none") {
				// The outer checkout of a repository this chain already has gives nothing.
				if ((roots.get(repo.logical) ?? place.root) !== place.root) continue;
				roots.set(repo.logical, place.root);
				// Another checkout of it may have been opened first.
				dir = join(repo.root, relative(place.root, at));
			}
			const view = session ? sessionView(session) : repo?.trees?.base ?? diskView;
			const trusted = isTrusted(this.trust, dir, logical), top = repo?.root === dir && !repo.reason?.endsWith("not trusted");
			let config: Pick<LayerConfig, "rules" | "context" | "declared"> | undefined;
			if (trusted) {
				const read = session?.resolution.layers.find((layer) => layer.root === dir)?.config;
				await this.include(repo, [join(dir, ".pi")]);
				const file = read ? undefined : await view.file(join(dir, LAYER_FILE));
				const parsed = file && parseLayerConfig(file.text ?? await repo!.trees!.text(file), dir);
				config = read ?? (parsed && "config" in parsed ? parsed.config : undefined);
			}
			const folders = physicalChain.has(at) ? [dir] : [];
			const ruleDirs = [...new Set([...(config?.rules ?? []), ...(top ? DEFAULT_RULES : [])])].map((name) => join(dir, name));
			const contexts = (config?.context ?? []).map((name) => join(dir, name)).filter((path) => !leftToPi({ folders }, config!, path));
			await this.include(repo, [...names.map((name) => join(dir, name)), ...contexts, ...ruleDirs]);
			const files = await loadsOf(view, { root: dir, logical, folders, outer: [], candidates: [], app: false }, contexts, ruleDirs);
			if (!files.size && !top && !config && at !== keep) continue;
			// Sessions below a layer that lists its context load nothing beside the list, whichever file pi picks for a session in the folder itself.
			const only = config?.declared.includes("context") && contexts.length ? contexts : undefined, mine = only?.filter((path) => !nested(repo, path));
			const loads: Load[] = [];
			for (const [slot, file] of files) {
				if (loaded.has(file.key)) continue;
				loaded.add(file.key);
				const doc = await this.doc(file, repo, view);
				if (slot.startsWith("rule ")) doc.rule = true;
				loads.push({ doc, kind: kindOf(doc.text), ...(only && !slot.startsWith("rule ") && !only.includes(file.path) ? { here: true } : {}) });
			}
			const first = [...files].find(([slot, { key, path }]) => !slot.startsWith("rule ") && (!mine || mine.includes(path)) && this.docs.get(key)!.repo === repo && !nested(repo, key))?.[0];
			// A context file this session does not load is still the one to go on with: a second name beside it would hide it, or be hidden.
			const there = (path: string) => (repo?.trees && !session ? repo.files.has(slashes(relative(repo.root, path))) : realDisk.kind(path) === "file");
			// Where all of the list is in submodules, `place` refuses.
			const context = first ? this.docs.get(files.get(first)!.key)! : await this.place(mine ? mine.find(there) ?? mine[0] ?? only![0]! : names.map((name) => join(dir, name)).find(there) ?? join(dir, "AGENTS.md"), repo);
			const listed = (session?.resolution.layers.find((layer) => layer.root === dir)?.config.skills ?? this.skillsOf(dir)).map((name) => join(dir, name));
			const skills = [...listed, ...(top ? [".agents/skills", ".pi/skills"] : []).map((name) => join(dir, name))];
			// New wording for this level stays in its own repository, in a folder the layer lists: sessions below it load no other. Where all of those are in submodules, `place` refuses.
			const own = (paths: string[]) => paths.find((path) => !nested(repo, path)) ?? paths[0];
			levels.unshift({ name: tilde(logical), logical, dir, repo, loads, context, ruleDir: own(config?.rules.length ? ruleDirs.slice(0, new Set(config.rules).size) : ruleDirs), skillDir: own(listed.length ? listed : skills), skillBytes: [...new Set(skills.flatMap((path) => skillFiles(path)).map(physical))].reduce((sum, path) => sum + skillCost(realDisk.read(path) ?? ""), 0) });
		}
		return [await this.user(), ...levels];
	}

	private skillsOf(dir: string): string[] {
		const text = realDisk.read(join(dir, LAYER_FILE)), parsed = text === undefined ? undefined : parseLayerConfig(text, dir);
		return parsed && "config" in parsed ? parsed.config.skills : [];
	}

	/** Indexes these paths; a link or a submodule on the way is indexed itself, so that what is behind it is found. */
	private async include(repo: Repo | undefined, paths: string[]): Promise<void> {
		await repo?.trees?.include(paths.map((path) => passes(repo, path) ?? path));
	}

	/** Where new wording goes: the file of that name with the links on the way followed, with the text it has already. */
	async place(path: string, repo: Repo | undefined): Promise<Doc> {
		if (nested(repo, path)) return { ...this.fresh(path, repo), write: undefined, why: "it stands in a submodule, and new wording of this level stays in its own repository; choose the level of the submodule, or list a file or folder of this one in .pi/layer.json" };
		if (this.options.target === "next" && repo?.trees) {
			await this.include(repo, [path]);
			const at = await repo.trees.base.real(path), file = at === undefined ? undefined : await repo.trees.base.file(at);
			if (file) return this.doc(file, repo, repo.trees.base);
			const doc = this.fresh(at ?? path, repo);
			if (at === undefined) return { ...doc, write: undefined, why: "a link or a submodule on the way leads out of its repository" };
			this.docs.set(at, doc);
			return doc;
		}
		const at = physical(path), doc = this.fresh(at, repo);
		// The session reads no such file, but there is one: its text must not go unseen.
		return this.docs.has(at) || realDisk.read(at) === undefined ? doc : { ...doc, write: undefined, why: "it exists, and this session does not load it" };
	}

	/** A file that is not there yet. */
	fresh(path: string, repo: Repo | undefined): Doc {
		const known = this.docs.get(path);
		if (known) return known;
		const mine = this.mine(path);
		return { key: path, file: repo ? `${this.label(repo)}/${slashes(relative(repo.root, path))}` : tilde(path), text: "", repo, ...(mine ? { write: "disk", disk: realDisk.read(path) } : this.options.target === "next" && repo?.trees ? { write: "commit" } : {}) };
	}

	/** The user's own files. A generated one stands for its sources, which are what an edit changes. */
	private async user(): Promise<Level> {
		const dir = this.userDir, main = names.map((name) => join(dir, name)).find((path) => realDisk.kind(path) === "file") ?? join(dir, "AGENTS.md");
		const loads: Load[] = [];
		const add = async (path: string) => {
			let doc = this.docs.get(physical(path));
			// Only a place for new wording: the version its repository has lacks the file, and the disk has it.
			if (doc?.write === "commit" && !doc.repo!.files.has(slashes(relative(doc.repo!.root, doc.key))) && realDisk.kind(path) === "file") doc = undefined;
			const place = checkoutOf(dirname(physical(path)), realDisk);
			if (!doc && place.kind !== "none" && this.options.target === "next") {
				// Git runs only in trusted repositories; a source in any other is a plain file.
				const repo = this.trusts(place.root, logicalOf(place.root, realDisk)) ? await this.repo(place.root) : undefined;
				if (repo?.trees && repo.root === place.root) {
					await this.include(repo, [physical(path)]);
					const file = await repo.trees.base.file(physical(path));
					if (file) doc = await this.doc(file, repo, repo.trees.base);
				}
			}
			if (!doc) {
				const text = realDisk.read(path);
				doc = { key: physical(path), file: tilde(physical(path)), text: text ?? "", ...(this.options.target === "next" ? { write: "disk", disk: text } : {}) };
				this.docs.set(doc.key, doc);
			}
			loads.push({ doc, kind: kindOf(doc.text) });
		};
		const generated = [...this.trust.sources?.keys() ?? []].filter((path) => path !== physical(main) && under(path, dir));
		for (const path of [physical(main), ...generated]) for (const source of this.trust.sources?.get(path) ?? [path]) await add(source);
		const skills = [join(dir, "skills"), join(homedir(), ".agents", "skills")];
		return { name: USER, logical: dir, dir, loads, context: loads[0]!.doc, skillBytes: [...new Set(skills.flatMap((path) => skillFiles(path)).map(physical))].reduce((sum, path) => sum + skillCost(realDisk.read(path) ?? ""), 0) };
	}

	/** What the user does about a repository left out because nobody trusts it; an agent may not do it for him. */
	get trusting(): string | undefined {
		return this.skipped.some((line) => line.endsWith("not trusted, not searched")) ? `Only the user decides whom to trust: he adds the repository's path to "trusted" in ${tilde(this.trust.file)}, then /reload` : undefined;
	}

	/** The repositories below a level: submodules, and for the user level what `base` and `trusted` name. */
	async below(level: Level): Promise<Repo[]> {
		const found = new Map<string, Repo>();
		const add = async (path: string) => {
			const place = checkoutOf(path, realDisk);
			if (place.kind === "none" || place.root !== path) return void this.skipped.push(`${tilde(path)}: no checkout`);
			const repo = await this.repo(path);
			if (found.has(repo.logical)) return;
			if (repo.reason?.endsWith("not trusted")) return void this.skipped.push(`${repo.reason}, not searched`);
			found.set(repo.logical, repo);
			if (repo.reason) this.skipped.push(`${repo.reason}; its files were read from the disk`);
			await inside(repo, repo.root);
		};
		const inside = async (repo: Repo, dir: string) => {
			for (const [path, mode] of repo.files) {
				if (mode !== "160000" || !under(join(repo.root, path), dir)) continue;
				await add([repo.root, repo.logical].map((root) => join(root, path)).find((at) => realDisk.kind(join(at, ".git"))) ?? join(repo.logical, path));
			}
		};
		if (level.name === USER) for (const path of new Set([...this.trust.base?.keys() ?? [], ...this.trust.trusted])) await add(path);
		else if (level.repo) await inside(level.repo, level.dir);
		return [...found.values()];
	}

	/** Every instruction file of a repository below `dir`, nested ones included. */
	async within(repo: Repo, dir = repo.root): Promise<Doc[]> {
		if (!repo.trees) return (await this.chain(repo.root)).filter((level) => level.repo === repo).flatMap((level) => level.loads.map(({ doc }) => doc));
		const { trees } = repo, view = trees.base, docs = new Set<Doc>();
		const paths = [...repo.files.keys()].map((path) => join(repo.root, path)).filter((path) => under(path, dir));
		const contexts = paths.filter((path) => names.includes(basename(path))), dirs = DEFAULT_RULES.map((name) => join(repo.root, name)).filter((path) => under(path, dir));
		const configs = paths.filter((path) => path.endsWith(`${sep}${LAYER_FILE}`));
		await this.include(repo, [...contexts, ...dirs, ...configs]);
		for (const path of configs) {
			const file = await view.file(path), root = dirname(dirname(path)), parsed = file && parseLayerConfig(await trees.text(file), root);
			if (!parsed || !("config" in parsed)) continue;
			contexts.push(...parsed.config.context.map((name) => join(root, name)));
			dirs.push(...parsed.config.rules.map((name) => join(root, name)));
		}
		await this.include(repo, [...contexts, ...dirs]);
		for (const path of contexts) {
			const file = await view.file(path);
			if (file) docs.add(await this.doc(file, repo, view));
		}
		for (const path of dirs) for (const file of await view.markdown(path)) docs.add(Object.assign(await this.doc(file, repo, view), { rule: true }));
		return [...docs];
	}

	/** The context file pi picks now in the folder of one the base has no more. */
	async heir(repo: Repo, path: string): Promise<Doc | undefined> {
		const at = names.indexOf(basename(path)) < 0 ? undefined : names.map((name) => slashes(join(dirname(path), name))).find((one) => repo.files.has(one));
		return at === undefined ? undefined : this.at(repo, at);
	}

	/** One committed file of a repository, by its path there. */
	async at(repo: Repo, path: string): Promise<Doc | undefined> {
		const key = join(repo.root, path);
		if (!repo.trees) return this.docs.get(key);
		await this.include(repo, [key]);
		const file = await repo.trees.base.file(key);
		return file && this.doc(file, repo, repo.trees.base);
	}

	async close(): Promise<void> {
		for (const opening of this.repos.values()) {
			const repo = await opening.catch(() => undefined);
			repo?.trees?.close();
			await repo?.next.close();
		}
	}
}

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type GitCall, runGit } from "./base-tree.ts";

// `agents/next`: the branch edits of the instructions are committed to, one per repository. Everything is done with git's plumbing. No checkout is made, no working tree is touched, nothing is pushed.

export const NEXT = "agents/next";
const LOCAL = `refs/heads/${NEXT}`;

/** A file that `agents/next` and the base both changed: its text at their fork, on the branch and on the base. */
export interface OpenFile {
	path: string;
	fork: string;
	branch: string;
	base: string;
}

export interface Tip {
	/** The base's commit. */
	base: string;
	/** What the local branch has to be when an edit is written; empty when there is none. */
	local: string;
	/** The commit an edit is made on: the branch with the base taken in, or the base itself. */
	on: string;
	state: "new" | "open" | "landed";
	/** Files whose open edits did not merge with the base. In `on` they have the base's text. */
	conflicts: OpenFile[];
	diverged: boolean;
}

export interface Change {
	/** Undefined removes the file. */
	text: string | undefined;
	mode: string;
}

export interface NextBranch {
	open(ref: string): Promise<Tip | string>;
	/** The commit's own files, by path, with their modes. */
	files(commit: string): Promise<Map<string, string>>;
	/** Prepares a commit; no ref moves. */
	commit(on: string, changes: ReadonlyMap<string, Change>, message: string): Promise<string>;
	/** Where the branch is checked out. */
	checkedOut(): Promise<string | undefined>;
	move(commit: string, expected: string): Promise<void>;
	/** The commits of the branch, local and remote, whose message has this trailer. */
	trailers(key: string, ref: string): Promise<{ commit: string; values: string[] }[]>;
	/** The commits of the branch, local and remote, that go on from this one. */
	after(commit: string, ref: string): Promise<string[]>;
	/** The files an edit's commit changed, with their text before and after it; none for a merge. */
	changed(commit: string): Promise<{ path: string; before: string; after: string }[]>;
	/** Whether merging `commit` into the base gives the base's own tree, at its tip or at a commit since they parted. */
	landed(commit: string, base: string): Promise<boolean>;
	close(): Promise<void>;
}

export function nextBranch(root: string, signal: AbortSignal): NextBranch {
	const here = async (args: string[], call?: GitCall) => (await runGit(root, signal, args, call)).out.trim();
	const id = (name: string) => here(["rev-parse", "--verify", "--quiet", "--end-of-options", name], { answers: [1] });
	const within = async (old: string, commit: string) => (await runGit(root, signal, ["merge-base", "--is-ancestor", old, commit], { answers: [1] })).code === 0;
	const mergeBase = (a: string, b: string) => here(["merge-base", a, b], { answers: [1] });

	/**
	 * A git folder of our own that uses the repository's objects. The repository's configuration can name merge drivers, and here there is none of it.
	 */
	let folder: Promise<{ dir: string; env: Record<string, string> }> | undefined;
	const own = () => (folder ??= (async () => {
		const [common, format] = await Promise.all([here(["rev-parse", "--git-common-dir"]), here(["rev-parse", "--show-object-format"])]);
		const git = resolve(root, common), dir = await mkdtemp(join(tmpdir(), "pi-layers-git-"));
		await Promise.all([mkdir(join(dir, "objects")), mkdir(join(dir, "refs"))]);
		await writeFile(join(dir, "HEAD"), "ref: refs/heads/none\n");
		await writeFile(join(dir, "config"), `[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = ${format}\n`);
		const shallow = join(git, "shallow");
		return { dir, env: { GIT_DIR: dir, GIT_OBJECT_DIRECTORY: join(git, "objects"), GIT_INDEX_FILE: join(dir, "index"), ...(existsSync(shallow) ? { GIT_SHALLOW_FILE: shallow } : {}) } };
	})());
	const apart = async (args: string[], call: GitCall = {}) => {
		const { dir, env } = await own();
		return runGit(dir, signal, args, { ...call, env: { ...env, ...call.env } });
	};
	const merge = async (a: string, b: string) => {
		const { code, out } = await apart(["merge-tree", "--write-tree", "-z", "--no-messages", a, b], { answers: [1] });
		const [tree, ...stages] = out.split("\0").filter(Boolean), conflicts = new Map<string, string[]>();
		// `<mode> <id> <stage>\t<path>`: the fork, `a` and `b`. After a rename only the ids lead to the text, since the path is new to one side.
		for (const line of stages) {
			const tab = line.indexOf("\t"), [, oid, stage] = line.slice(0, tab).split(" "), path = line.slice(tab + 1);
			conflicts.set(path, Object.assign(conflicts.get(path) ?? [], { [Number(stage)]: oid! }));
		}
		return { tree: tree!, clean: code === 0, conflicts };
	};
	let identity: Promise<Record<string, string>> | undefined;
	const who = () => (identity ??= (async () => {
		const env: Record<string, string> = {};
		for (const role of ["AUTHOR", "COMMITTER"]) {
			const [, name, email] = /^(.*) <(.*)> \d+ [+-]\d+$/.exec(await here(["var", `GIT_${role}_IDENT`]))!;
			env[`GIT_${role}_NAME`] = name!;
			env[`GIT_${role}_EMAIL`] = email!;
		}
		return env;
	})());
	const record = async (tree: string, parents: string[], message: string) =>
		(await apart(["commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-F", "-"], { input: message, env: await who() })).out.trim();
	/** `tree` with some files set; `undefined` drops one. */
	const withFiles = async (tree: string, files: Iterable<[string, { mode: string; oid: string } | undefined]>) => {
		await apart(["read-tree", tree]);
		const none = "0".repeat(tree.length);
		await apart(["update-index", "-z", "--index-info"], { input: [...files].map(([path, file]) => `${file?.mode ?? "0"} ${file?.oid ?? none}\t${path}\0`).join("") });
		return (await apart(["write-tree"])).out.trim();
	};
	const text = async (commit: string, path: string) => (await runGit(root, signal, ["cat-file", "blob", `${commit}:${path}`], { answers: [128] })).out;

	const blob = async (oid: string | undefined) => (oid ? (await runGit(root, signal, ["cat-file", "blob", oid], { answers: [128] })).out : "");

	const tips = async (ref: string) => {
		const remotes = (await here(["remote"])).split("\n"), name = ref.replace(/^refs\/remotes\//, "");
		const remote = remotes.filter((remote) => name.startsWith(`${remote}/`)).sort((a, b) => b.length - a.length)[0] ?? "origin";
		const [local, fetched] = await Promise.all([id(`${LOCAL}^{commit}`), id(`refs/remotes/${remote}/${NEXT}^{commit}`)]);
		return { local, fetched };
	};

	const landed = async (commit: string, base: string) => {
		const fork = await mergeBase(commit, base);
		if (fork === commit) return true;
		if (!fork) return false;
		const paths = (await here(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--no-commit-id", fork, commit])).split("\0").filter(Boolean);
		if (!paths.length) return true;
		// Only a commit that touched these files can have brought the edit in.
		const since = (await here(["rev-list", "--full-history", `${fork}..${base}`, "--", ...paths])).split("\n").filter(Boolean);
		for (const at of new Set([base, ...since])) {
			const merged = await merge(at, commit);
			if (merged.clean && merged.tree === await id(`${at}^{tree}`)) return true;
		}
		return false;
	};

	const open = async (ref: string): Promise<Tip | string> => {
		const base = await id(`${ref}^{commit}`);
		if (!base) return "ref unavailable";
		const { local, fetched } = await tips(ref);
		const diverged = Boolean(local && fetched) && !(await within(local, fetched)) && !(await within(fetched, local));
		const tip = !local || (!diverged && fetched && await within(local, fetched)) ? fetched : local;
		const at = { base, local, diverged, conflicts: [] as OpenFile[] };
		if (!tip) return { ...at, on: base, state: "new" };
		const fork = await mergeBase(tip, base);
		if (!fork) return `${NEXT} and the base have no commit in common`;
		if (await landed(tip, base)) {
			// Its history goes on with the base's tree, so an entry the base dropped since does not come back.
			const on = fork === tip ? base : await record(await id(`${base}^{tree}`), [tip, base], `chore: continue ${NEXT} from ${ref}\n`);
			return { ...at, on, state: "landed" };
		}
		if (fork === base) return { ...at, on: tip, state: "open" };
		const merged = await merge(tip, base);
		const conflicts = await Promise.all([...merged.conflicts].map(async ([path, [, was, mine, theirs]]) => ({ path, fork: await blob(was), branch: await blob(mine), base: await blob(theirs) })));
		let tree = merged.tree;
		if (conflicts.length) {
			const entries = await listing(base);
			tree = await withFiles(tree, conflicts.map(({ path }) => [path, entries.get(path)]));
		}
		return { ...at, on: await record(tree, [tip, base], `chore: take ${ref} into ${NEXT}\n`), state: "open", conflicts };
	};

	const listing = async (commit: string) => new Map((await runGit(root, signal, ["ls-tree", "-rz", "--full-tree", commit])).out.split("\0").filter(Boolean).map((line) => {
		const tab = line.indexOf("\t"), [mode, , oid] = line.slice(0, tab).split(" ");
		return [line.slice(tab + 1), { mode: mode!, oid: oid! }] as const;
	}));

	return {
		open,
		landed,
		files: async (commit) => new Map([...await listing(commit)].map(([path, { mode }]) => [path, mode])),
		async commit(on, changes, message) {
			const files: [string, { mode: string; oid: string } | undefined][] = [];
			for (const [path, { text, mode }] of changes) files.push([path, text === undefined ? undefined : { mode, oid: (await apart(["hash-object", "-w", "--stdin"], { input: text })).out.trim() }]);
			return record(await withFiles(await id(`${on}^{tree}`), files), [on], message);
		},
		async checkedOut() {
			const { out } = await runGit(root, signal, ["worktree", "list", "--porcelain", "-z"]);
			const found = out.split("\0\0").find((tree) => tree.split("\0").includes(`branch ${LOCAL}`));
			return found && /worktree ([^\0]*)/.exec(found)?.[1];
		},
		async move(commit, expected) {
			// `core.hooksPath` does not stop hooks that a configuration defines itself (hook.<name>.command, git 2.54).
			const names = new Set((await here(["config", "--null", "--name-only", "--get-regexp", "^hook\\."], { answers: [1] })).split("\0").filter(Boolean).map((key) => key.slice(0, key.lastIndexOf("."))));
			const env = Object.fromEntries([...names].flatMap((name, i) => [[`GIT_CONFIG_KEY_${i}`, `${name}.enabled`], [`GIT_CONFIG_VALUE_${i}`, "false"]]));
			await here(["update-ref", "--create-reflog", "-m", "layers_edit", LOCAL, commit, expected || "0".repeat(commit.length)], { env: { ...env, GIT_CONFIG_COUNT: String(names.size) } });
		},
		async trailers(key, ref) {
			const { local, fetched } = await tips(ref), from = [local, fetched].filter(Boolean);
			if (!from.length) return [];
			const out = await here(["log", "-z", `--grep=^${key}: `, `--format=%H%n%(trailers:key=${key},valueonly,unfold)`, ...from]);
			return out.split("\0").filter(Boolean).map((record) => {
				const [commit, ...values] = record.trim().split("\n");
				return { commit: commit!, values: values.filter(Boolean) };
			});
		},
		async after(commit, ref) {
			const { local, fetched } = await tips(ref);
			return (await here(["rev-list", "--reverse", "--ancestry-path", ...[local, fetched].filter(Boolean), `^${commit}`])).split("\n").filter(Boolean);
		},
		async changed(commit) {
			const paths = (await here(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--no-commit-id", commit])).split("\0").filter(Boolean);
			return Promise.all(paths.map(async (path) => ({ path, before: await text(`${commit}^`, path), after: await text(commit, path) })));
		},
		close: async () => {
			if (folder) await rm((await folder).dir, { recursive: true, force: true });
		},
	};
}

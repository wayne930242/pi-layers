import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { ancestors, type Disk, physical, samePath, under } from "./disk.ts";
import { localConfig } from "./gitconfig.ts";

// Which git checkout a folder belongs to, and the path it stands for inside its superproject. A linked worktree has a `.git` file pointing at `<repo>/.git/worktrees/<name>`, a main checkout a `.git`
// folder, a submodule a `.git` file into `.git/modules/`. Everything is read from the disk; `git` is never started.
// Ported from pi-straw-boss `src/procs/worktree.ts` (checkoutOf, repositoryOf).

export type Checkout =
	| { kind: "linked"; root: string; gitdir: string }
	| { kind: "main"; root: string }
	| { kind: "submodule"; root: string }
	| { kind: "none" };

export type Located = Exclude<Checkout, { kind: "none" }>;

/** The nearest `.git` going up from `path` decides. `path` is physical. */
export function checkoutOf(path: string, disk: Disk): Checkout {
	for (let dir = path; ; dir = dirname(dir)) {
		const git = join(dir, ".git");
		const kind = disk.kind(git);
		if (kind === "dir") return { kind: "main", root: dir };
		if (kind === "file") {
			const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(disk.read(git) ?? "")?.[1];
			if (gitdir && /[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitdir)) {
				// As git checks it: the admin folder is there and its `gitdir` file points back at this `.git`. A file that only looks like a pointer is no worktree.
				const admin = resolve(dir, gitdir);
				const back = disk.read(join(admin, "gitdir"))?.trim();
				if (disk.kind(admin) === "dir" && back && physical(resolve(admin, back)) === join(dir, ".git")) return { kind: "linked", root: dir, gitdir };
				return { kind: "none" };
			}
			if (gitdir && /[\\/]modules[\\/]/.test(gitdir)) return { kind: "submodule", root: dir };
			return { kind: "none" };
		}
		if (dirname(dir) === dir) return { kind: "none" };
	}
}

const linkedCommon = (c: Extract<Located, { kind: "linked" }>) => resolve(c.root, c.gitdir, "..", "..");

/**
 * The checkout a linked worktree stands for: the main checkout of its repository. For a worktree of a submodule that is the submodule's checkout inside its superproject (from `core.worktree`,
 * or from the module path when the superproject is itself a linked worktree, `.git/worktrees/<id>/modules/...`). Other checkouts stand for themselves.
 */
export function repositoryOf(checkout: Located, disk: Disk): string {
	if (checkout.kind !== "linked") return checkout.root;
	const common = physical(linkedCommon(checkout));
	const claimed = claimedRepository(common, disk);
	// The worktree side alone is not proof: everything it names can be forged by whoever made the folder. The repository has to name the same git folder from its own side.
	return claimed !== undefined && ownsGitDir(claimed, common, disk) ? claimed : checkout.root;
}

/** Whether `repo`'s own `.git` is `common` (a main checkout) or a `gitdir:` file resolving to it (a submodule checkout). */
function ownsGitDir(repo: string, common: string, disk: Disk): boolean {
	const git = join(repo, ".git");
	const kind = disk.kind(git);
	if (kind === "dir") return physical(git) === common;
	if (kind !== "file") return false;
	const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(disk.read(git) ?? "")?.[1];
	return pointer !== undefined && physical(resolve(repo, pointer)) === common;
}

function claimedRepository(common: string, disk: Disk): string | undefined {
	for (let dir = common; dirname(dir) !== dir; dir = dirname(dir)) {
		if (basename(dir) !== "modules") continue;
		const admin = dirname(dir);
		const worktrees = dirname(admin);
		const main = basename(admin) === ".git";
		if (!main && !(basename(worktrees) === "worktrees" && basename(dirname(worktrees)) === ".git")) continue;
		const configured = localConfig(common, disk).worktree;
		if (configured) return physical(resolve(common, configured));
		const back = main ? undefined : disk.read(join(admin, "gitdir"))?.trim();
		if (!main && !back) return undefined;
		const parent = back ? dirname(resolve(admin, back)) : dirname(admin);
		// Nested modules/ folders are administrative. A module named differently from its checkout path needs core.worktree.
		return physical(join(parent, ...relative(dir, common).split(sep).filter((part) => part !== "modules")));
	}
	return physical(dirname(common));
}

export interface Place {
	checkout: Checkout;
	/** The checkout's own root, physical. */
	root?: string;
	/** The checkout it stands for (the main checkout of a linked worktree), else `root`. */
	repo?: string;
	/** The path `path` stands for: `repo` joined with the path inside the checkout. */
	logical: string;
}

/** Where a physical path is, as a checkout and as the path it stands for. */
export function placeOf(path: string, disk: Disk): Place {
	const checkout = checkoutOf(path, disk);
	if (checkout.kind === "none") return { checkout, logical: path };
	const repo = repositoryOf(checkout, disk);
	return { checkout, root: checkout.root, repo, logical: join(repo, relative(checkout.root, path)) };
}

/** How many enclosing checkouts are followed before giving up; a deeper or looping layout stops there with what it has. */
const MAX_DEPTH = 32;

/**
 * The path a physical path stands for, followed through every enclosing checkout: a submodule inside a superproject that is itself a linked worktree stands for the submodule's place in the
 * superproject's main checkout. Each step moves to the folder above the checkout's repository, so the walk ends at the top of the tree or at the depth limit.
 */
export function logicalOf(path: string, disk: Disk, depth = 0): string {
	const place = placeOf(path, disk);
	if (!place.root || !place.repo || depth >= MAX_DEPTH) return place.logical;
	const parent = dirname(place.repo);
	if (parent === place.repo) return place.logical;
	return join(logicalOf(parent, disk, depth + 1), basename(place.repo), relative(place.root, path));
}

/**
 * The folders at and above `path` where layers are looked for, outermost first: inside each checkout its own physical folders (a worktree's files, never the main checkout's), and above it the
 * folders around the checkout it stands for, repeated through every enclosing checkout. Each step stops at `home` when its folder is inside it (see `ancestors`).
 */
export function standingChain(path: string, disk: Disk, home?: string, depth = 0): string[] {
	const place = placeOf(path, disk);
	if (!place.root || !place.repo || depth >= MAX_DEPTH) return ancestors(path, home);
	const root = place.root;
	const inside = ancestors(path, home).filter((dir) => under(dir, root));
	const parent = dirname(place.repo);
	// A step that already reached home goes no higher.
	const stopped = home !== undefined && inside[0] !== undefined && samePath(inside[0], home);
	return [...(parent === place.repo || stopped ? [] : standingChain(parent, disk, home, depth + 1)), ...inside];
}

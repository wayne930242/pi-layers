import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Real git trees for the resolver and the extension tests: an umbrella repository with a layer, a submodule, a linked worktree of that submodule outside the tree, a linked worktree of the umbrella,
// an unrelated repository, and a folder whose layer.json is broken.

const env = {
	...process.env,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: "pipe" });
}

export function put(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

export interface Fixture {
	base: string;
	umbrella: string;
	submodule: string;
	submoduleWorktree: string;
	umbrellaWorktree: string;
	unrelated: string;
	broken: string;
	/** A trust file that trusts the umbrella. */
	trusted: string;
	/** A trust file that trusts nothing. */
	untrusted: string;
	cleanup(): void;
}

export const SVC_MAIN_RULE = "Service rule from the main checkout.";
export const SVC_WORKTREE_RULE = "Service rule from the feature worktree.";

export function buildFixture(): Fixture {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-")));
	const source = join(base, "svc-source");
	put(join(source, "src", "main.ts"), "export {};\n");
	put(join(source, "AGENTS.md"), "Service instructions.\n");
	put(join(source, ".agents", "rules", "svc.md"), `${SVC_MAIN_RULE}\n`);
	put(join(source, ".agents", "rules", "svc-src.md"), "---\npaths: src/**/*.ts\n---\nService source rule.\n");
	git(source, "init", "-q");
	git(source, "add", ".");
	git(source, "commit", "-qm", "init");

	const umbrella = join(base, "umbrella");
	put(
		join(umbrella, ".pi", "layer.json"),
		JSON.stringify({
			name: "acme",
			skills: ["skills"],
			prompts: ["prompts"],
			context: ["AGENTS.md", "docs/readme.md", "docs/missing.md"],
			mcpServers: { hq: { command: "node", args: ["-e", ""] } },
		}),
	);
	put(join(umbrella, "AGENTS.md"), "Umbrella instructions.\n");
	put(join(umbrella, "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill.\n---\nDemo.\n");
	put(join(umbrella, "prompts", "hello.md"), "Hello.\n");
	put(join(umbrella, ".agents", "rules", "outer.md"), "Outer umbrella rule.\n");
	put(join(umbrella, ".agents", "rules", "svc-scope.md"), "---\npaths:\n  - apps/svc/**/*.ts\n---\nUmbrella rule for service sources.\n");
	put(join(umbrella, "docs", "readme.md"), "Docs.\n");
	git(umbrella, "init", "-q");
	git(umbrella, "add", ".");
	git(umbrella, "commit", "-qm", "init");
	git(umbrella, "submodule", "add", "-q", `file://${source}`, "apps/svc");
	git(umbrella, "commit", "-qm", "add service");
	const submodule = join(umbrella, "apps", "svc");

	const submoduleWorktree = join(base, "wt", "svc", "feat");
	git(submodule, "worktree", "add", "-q", submoduleWorktree, "-b", "feat");
	put(join(submoduleWorktree, ".agents", "rules", "svc.md"), `${SVC_WORKTREE_RULE}\n`);
	git(submoduleWorktree, "commit", "-qam", "change rule");

	const umbrellaWorktree = join(base, "umbrella-feat");
	git(umbrella, "worktree", "add", "-q", umbrellaWorktree, "-b", "ufeat");

	const unrelated = join(base, "unrelated");
	put(join(unrelated, "README.md"), "Unrelated.\n");
	git(unrelated, "init", "-q");

	const broken = join(base, "broken");
	put(join(broken, ".pi", "layer.json"), "{ not json");
	mkdirSync(join(broken, "sub"), { recursive: true });

	const trusted = join(base, "agent", "trusted.json");
	put(trusted, JSON.stringify({ trusted: [umbrella] }));
	const untrusted = join(base, "agent", "untrusted.json");
	put(untrusted, JSON.stringify({ trusted: [] }));

	return { base, umbrella, submodule, submoduleWorktree, umbrellaWorktree, unrelated, broken, trusted, untrusted, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

export interface NestedTree {
	/** Holds the `outer` layer and the umbrella's main checkout. */
	org: string;
	umbrella: string;
	/** A linked worktree of the umbrella outside `org`, with its submodule initialised. */
	umbrellaWorktree: string;
	/** The submodule checkout inside that worktree. */
	worktreeSubmodule: string;
	/** A linked worktree of that submodule, elsewhere. */
	worktreeSubmoduleWorktree: string;
}

/** An `outer` layer above an umbrella's main checkout, reached from a superproject worktree that lives outside it. */
export function buildNestedTree(fx: Fixture): NestedTree {
	const org = join(fx.base, "org");
	put(join(org, ".pi", "layer.json"), JSON.stringify({ name: "outer" }));
	const umbrella = join(org, "umbrella");
	put(join(umbrella, ".pi", "layer.json"), JSON.stringify({ name: "acme" }));
	git(umbrella, "init", "-q");
	git(umbrella, "add", ".");
	git(umbrella, "commit", "-qm", "init");
	git(umbrella, "submodule", "add", "-q", `file://${join(fx.base, "svc-source")}`, "apps/svc");
	git(umbrella, "commit", "-qm", "add service");
	const umbrellaWorktree = join(fx.base, "elsewhere", "uw");
	git(umbrella, "worktree", "add", "-q", umbrellaWorktree, "-b", "uw");
	git(umbrellaWorktree, "submodule", "update", "--init", "-q");
	const worktreeSubmodule = join(umbrellaWorktree, "apps", "svc");
	const worktreeSubmoduleWorktree = join(fx.base, "elsewhere", "wt", "svc-uw");
	git(worktreeSubmodule, "worktree", "add", "-q", worktreeSubmoduleWorktree, "-b", "svc-uw");
	return { org, umbrella, umbrellaWorktree, worktreeSubmodule, worktreeSubmoduleWorktree };
}

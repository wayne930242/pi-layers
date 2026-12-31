import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { git, put } from "./fixture.ts";
import { harness, type Harness } from "./harness.ts";

export const NEXT = "refs/heads/agents/next";
export const read = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
export const ref = (root: string, name: string) => {
	try {
		return read(root, "rev-parse", "--verify", "--quiet", name);
	} catch {
		return "";
	}
};
export const next = (root: string, path = "AGENTS.md") => `${read(root, "show", `${NEXT}:${path}`)}\n`;
export const save = (root: string, files: Record<string, string> = {}, message = "change") => {
	for (const [name, text] of Object.entries(files)) put(join(root, name), text);
	git(root, "add", "-A");
	git(root, "commit", "-qm", message, "--allow-empty");
};

/** A repository whose base is `origin/HEAD`, moved by `publish`. */
export function repository(root: string, files: Record<string, string>) {
	git(join(root, ".."), "init", "-q", root);
	git(root, "config", "user.name", "tester");
	git(root, "config", "user.email", "tester@example.invalid");
	save(root, files);
	publish(root);
}
export const publish = (root: string, commit = "HEAD") => git(root, "update-ref", "refs/remotes/origin/HEAD", commit);

export type Answers = (entry: string) => string;
export interface Ask {
	words: string[];
	level?: string;
	target?: string;
}

export function workspace(t: TestContext, user = "User instructions stay here.\n") {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "layers edit-"))), agent = join(dir, "agent"), trustFile = join(agent, "pi-layers.json"), sessions: Harness[] = [];
	put(join(agent, "AGENTS.md"), user);
	t.after(async () => {
		for (const h of sessions) await h.fire("session_shutdown");
		rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});
	// The user's own skills count for the user level and differ from one machine to the next.
	const configure = (config: object) => put(trustFile, JSON.stringify({ budget: { [agent]: 1_000_000 }, ...config }));
	configure({ trusted: [dir] });
	return {
		dir, agent, configure, trustFile,
		userText: () => readFileSync(join(agent, "AGENTS.md"), "utf8"),
		session: (cwd: string) => {
			const h = harness(cwd, { trustFile, promptWaitMs: 30_000 });
			sessions.push(h);
			return h;
		},
	};
}

/** One repository with an old linked worktree, the session's folder. */
export function project(t: TestContext, files: Record<string, string> = {}) {
	const space = workspace(t), main = join(space.dir, "web"), wt = join(space.dir, "wt");
	repository(main, { "AGENTS.md": "# Web\n\n- Run the unit tests first.\n- Use tabs for indentation.\n", ...files });
	git(main, "worktree", "add", "-qb", "feature", wt);
	return { ...space, main, wt, h: space.session(wt) };
}

export const look = (h: Harness, ask: Ask) => h.tool("layers_edit", { action: "look", ...ask });
/** The entries of a look: id, place and text. */
export function entries(report: string) {
	return [...report.matchAll(/^\[([0-9a-f]{8}(?:-\d+)?)\] (.+?):\d+(?: \((.+)\))?\n?/gm)].map((match, i, all) => ({ id: match[1]!, file: match[2]!, note: match[3], text: report.slice(match.index + match[0].length, all[i + 1]?.index).trim() }));
}
export const ids = (report: string, answer: Answers = () => "keep") => entries(report).map(({ id, file, text }) => ({ id, answer: answer(`${file} ${text}`), reason: "it is settled anew" }));

/** Look, then apply with one answer per entry. */
export async function edit(h: Harness, ask: Ask, change: { text?: string; answer?: Answers; [key: string]: unknown }) {
	const { answer, ...rest } = change, report = await look(h, ask);
	return h.tool("layers_edit", { action: "apply", reason: "Settle one way of working", answers: ids(report, answer), ...rest });
}
/** The edit is refused, and neither a ref, a checkout nor a user file moves. */
export async function refused(roots: string[], run: () => Promise<unknown>, why: RegExp) {
	const state = () => roots.map((root) => (existsSync(join(root, ".git")) ? [read(root, "for-each-ref"), read(root, "status", "--porcelain")] : readFileSync(root, "utf8")));
	const before = state();
	await assert.rejects(run, why);
	assert.deepEqual(state(), before, "nothing was written");
}

/** An umbrella with two submodules that say the same, and an old worktree of the first one. */
export function umbrella(t: TestContext, files: Record<string, string> = { "AGENTS.md": "Umbrella intro line.\n", ".pi/layer.json": '{"name":"umbrella"}' }) {
	const space = workspace(t), root = join(space.dir, "umbrella"), wt = join(space.dir, "wt-a");
	repository(root, files);
	for (const name of ["a", "b"]) {
		const source = join(space.dir, `${name}-source`);
		repository(source, { "AGENTS.md": `Project ${name} intro line.\n\n- Merge by squash, with one approval.\n`, "docs/house.md": `House rule ${name}: name every branch after its ticket.\n` });
		git(root, "submodule", "add", "-q", source, `apps/${name}`);
		const checkout = join(root, "apps", name);
		git(checkout, "config", "user.name", "tester");
		git(checkout, "config", "user.email", "tester@example.invalid");
		publish(checkout);
	}
	save(root);
	publish(root);
	const a = join(root, "apps/a"), b = join(root, "apps/b");
	git(a, "worktree", "add", "-qb", "feature", wt);
	return { ...space, root, a, b, wt, h: space.session(wt) };
}

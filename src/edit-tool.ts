import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { apply, type Edit, Refusal, type Samples } from "./apply.ts";
import { noteSizes } from "./budget.ts";
import { Desk, type Target, USER } from "./desk.ts";
import { checkoutOf, logicalOf } from "./checkout.ts";
import { expandHome, physical, realDisk } from "./disk.ts";
import { governed } from "./guard.ts";
import { askModel, describeFinding } from "./reader.ts";
import { describeFound, type Query, search } from "./search.ts";

// The tool `layers_edit`, and the block on plain edits of the files it governs.

export const EDIT_TOOL = "layers_edit";
/** Emitted with `{ path, text, reply }`; a TTSR extension answers with the failing samples, or a promise of them. */
export const SAMPLES_EVENT = "pi-layers:check-stream-rule";
export const DESCRIPTION = "Edit standing instructions (AGENTS.md, rules) for everyone on a project, or the user's own. look: what each level says on a matter. apply: the new wording with an answer for every entry look returned. Never for temporary notes.";
const ROUNDS = 3;

const text = (description: string) => ({ type: "string", description });
const texts = (description: string) => ({ type: "array", items: { type: "string" }, description });
export const PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["action"],
	properties: {
		action: { type: "string", enum: ["look", "apply"] },
		text: text("look: the statement. apply: its final wording; omit to only remove"),
		words: texts("look: a few search words, in every language the files use"),
		level: text('Folder of the level, or "user"; the lowest that covers every place the statement holds'),
		target: { type: "string", enum: ["next", "branch"], description: "next (default): commit on agents/next. branch: this checkout, for what belongs to its own work" },
		form: { type: "string", enum: ["stream", "rule", "skill", "sentence"], description: "Default sentence" },
		file: text("Name of the rule or skill"),
		paths: texts("Globs of a new rule"),
		under: text("Heading for a new sentence"),
		reason: text("apply: for the commit message, in neutral words, never quoting the conversation"),
		answers: {
			type: "array",
			items: {
				type: "object",
				required: ["id", "answer"],
				properties: { id: { type: "string" }, answer: { type: "string", enum: ["keep", "merge", "replace", "remove"] }, reason: text("Unless keep") },
			},
		},
	},
} as const;

interface Input extends Partial<Omit<Edit, "text">> {
	action: "look" | "apply";
	text?: string;
	words?: string[];
	level?: string;
	target?: Target;
}

type Context = Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "model" | "modelRegistry" | "thinkingLevel" | "sessionManager" | "ui">;

function userTexts(ctx: Context): string[] {
	return ctx.sessionManager.getBranch().flatMap((entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		return typeof content === "string" ? [content] : content.flatMap((part) => (part.type === "text" ? [part.text] : []));
	});
}

/** The folder an edit is judged from: the session's, or for the target `branch` a level in another checkout, such as a worktree the session works in from outside. */
function placeOf(ctx: Context, target: Target, level: string | undefined): { cwd: string; appTrusted: boolean } {
	const here = { cwd: ctx.cwd, appTrusted: ctx.isProjectTrusted() };
	if (target !== "branch" || level === undefined || level === USER) return here;
	const own = checkoutOf(physical(ctx.cwd), realDisk), there = checkoutOf(level, realDisk);
	// The main checkout names the level of its own worktree too, as look prints it.
	if (there.kind === "none" || (own.kind !== "none" && (own.root === there.root || logicalOf(own.root, realDisk) === there.root))) return here;
	return { cwd: level, appTrusted: here.appTrusted && own.kind !== "none" && logicalOf(own.root, realDisk) === logicalOf(there.root, realDisk) };
}

export interface EditToolOptions {
	trustFile: () => string;
	/** The context files this session has loaded, as its last prompt showed them. */
	loaded: () => readonly string[];
}

export function registerEditTool(pi: ExtensionAPI, { trustFile, loaded }: EditToolOptions) {
	let looked: Query | undefined;
	/** The reader's refusals of edits of one level, since the user last had a word. */
	const refusals = new Map<string, number>();

	const samples = (signal: AbortSignal): Samples => async (path, rule) => {
		let answer: Promise<unknown> | undefined;
		pi.events.emit(SAMPLES_EVENT, { path, text: rule, reply: (value: unknown) => (answer ??= Promise.resolve(value)) });
		if (!answer) return undefined;
		const stop = new Promise<never>((_, fail) => signal.addEventListener("abort", () => fail(signal.reason), { once: true }));
		const failed = await Promise.race([answer, stop]);
		return Array.isArray(failed) ? failed.map(String) : ["the TTSR extension gave no list of failing samples"];
	};

	const run = async (given: Input, signal: AbortSignal, ctx: Context): Promise<string> => {
		// A relative level is meant from the session's folder, whichever checkout the edit is then judged from.
		const input = given.level === undefined || given.level === USER ? given : { ...given, level: physical(resolve(ctx.cwd, expandHome(given.level))) };
		const refused = refusals.get(looked?.level ?? "") ?? 0;
		if (input.action === "apply" && refused >= ROUNDS) throw new Error("the fresh reader refused this three times; the edit and its findings are with the user. Wait for an answer");
		const target = input.target ?? (input.action === "apply" ? looked?.target : undefined) ?? "next";
		const desk = new Desk({ ...placeOf(ctx, target, input.level ?? looked?.level), trustFile: trustFile(), target, signal });
		try {
			if (desk.trust.error) throw new Error(`${desk.trust.file}: ${desk.trust.error}`);
			if (input.action === "look") {
				looked = undefined;
				const words = (input.words ?? []).map((word) => word.trim()).filter(Boolean);
				if (!words.length) throw new Error('look needs "words": a few that an entry on this matter would hold');
				const query: Query = { statement: input.text, words, level: input.level, target };
				const found = await search(desk, query);
				if (target === "next") await noteSizes(desk, found.levels);
				const { text, complete } = describeFound(desk, query, found);
				if (complete) looked = query;
				return text;
			}
			if (!looked?.level) throw new Error("look first, with a level, and until it shows every entry");
			if (target !== looked.target || (input.level !== undefined && input.level !== looked.level)) throw new Error(`the last look was at ${looked.level}, target ${looked.target}; look again for another level or target`);
			const edit: Edit = { text: input.text, form: input.form ?? "sentence", file: input.file, paths: input.paths, under: input.under, reason: input.reason ?? "", answers: input.answers ?? [] };
			const done = await apply(desk, looked, edit, { ask: askModel(ctx), samples: samples(signal), said: () => userTexts(ctx) });
			looked = undefined;
			refusals.clear();
			return done.report;
		} catch (error) {
			if (!(error instanceof Refusal) || !error.findings) throw error;
			refusals.set(looked!.level!, refused + 1);
			if (refused + 1 < ROUNDS) throw error;
			const open = error.findings.map(describeFinding).join("\n");
			ctx.ui.notify(`pi-layers: an edit of ${looked!.level} was refused three times.\n\n${input.text ?? "(removals only)"}\n\nOpen findings:\n${open}`, "warning");
			throw new Error(`${error.message}\n\nThis was the third refusal. ${process.env.PI_SUBAGENT_ID ? "Stop, and report the edit and the open findings, with both passages, to the session that started you" : "The user was shown the edit and the open findings: stop, and ask with both passages"}`);
		} finally {
			await desk.close();
		}
	};

	pi.registerTool({
		name: EDIT_TOOL,
		label: "Layers edit",
		description: DESCRIPTION,
		parameters: PARAMETERS as never,
		executionMode: "sequential",
		async execute(_id: string, params: unknown, signal: AbortSignal | undefined, _update: unknown, ctx: unknown) {
			const report = await run(params as Input, signal ?? new AbortController().signal, ctx as Context);
			return { content: [{ type: "text" as const, text: report }], details: undefined };
		},
	});

	return {
		/** The user, or the session above, had a word, so an edit that rested can go on. */
		heard: () => refusals.clear(),
		/** Why a plain edit of this file is blocked, if it is. */
		async refuse(path: string, ctx: ExtensionContext): Promise<string | undefined> {
			if (!pi.getActiveTools().includes(EDIT_TOOL)) return undefined;
			const place = checkoutOf(physical(ctx.cwd), realDisk);
			const app = place.kind !== "none" && ctx.isProjectTrusted() ? place.root : undefined;
			if (!(await governed(path, { trustFile: trustFile(), app, loaded: loaded() }, ctx.signal ?? new AbortController().signal))) return undefined;
			return `${path} holds standing instructions. Change it with ${EDIT_TOOL}: look, then apply; target "branch" writes to the checkout its "level" lies in, and look names it.`;
		},
	};
}

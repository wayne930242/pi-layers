import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { apply, type Edit, Refusal, type Samples } from "./apply.ts";
import { noteSizes } from "./budget.ts";
import { Desk, type Target } from "./desk.ts";
import { checkoutOf } from "./checkout.ts";
import { physical, realDisk } from "./disk.ts";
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

export interface EditToolOptions {
	trustFile: () => string;
	/** The context files this session has loaded, as its last prompt showed them. */
	loaded: () => readonly string[];
}

export function registerEditTool(pi: ExtensionAPI, { trustFile, loaded }: EditToolOptions) {
	let looked: Query | undefined;
	let refusals = 0;

	const samples = (signal: AbortSignal): Samples => async (path, rule) => {
		let answer: Promise<unknown> | undefined;
		pi.events.emit(SAMPLES_EVENT, { path, text: rule, reply: (value: unknown) => (answer ??= Promise.resolve(value)) });
		if (!answer) return undefined;
		const stop = new Promise<never>((_, fail) => signal.addEventListener("abort", () => fail(signal.reason), { once: true }));
		const failed = await Promise.race([answer, stop]);
		return Array.isArray(failed) ? failed.map(String) : ["the TTSR extension gave no list of failing samples"];
	};

	const run = async (input: Input, signal: AbortSignal, ctx: Context): Promise<string> => {
		if (input.action === "apply" && refusals >= ROUNDS) throw new Error("the fresh reader refused this three times; the edit and its findings are with the user. Wait for an answer");
		const target = input.target ?? (input.action === "apply" ? looked?.target : undefined) ?? "next";
		const desk = new Desk({ cwd: ctx.cwd, trustFile: trustFile(), appTrusted: ctx.isProjectTrusted(), target, signal });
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
			refusals = 0;
			return done.report;
		} catch (error) {
			if (!(error instanceof Refusal) || !error.findings || ++refusals < ROUNDS) throw error;
			const open = error.findings.map(describeFinding).join("\n");
			ctx.ui.notify(`pi-layers: an edit of ${looked!.level} was refused three times.\n\n${input.text ?? "(removals only)"}\n\nOpen findings:\n${open}`, "warning");
			throw new Error(`${error.message}\n\nThis was the third refusal. The user was shown the edit and the open findings: stop, and ask with both passages`);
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
		/** The user spoke, so an edit that rested can go on. */
		heard: () => { refusals = 0; },
		/** Why a plain edit of this file is blocked, if it is. */
		async refuse(path: string, ctx: ExtensionContext): Promise<string | undefined> {
			if (!pi.getActiveTools().includes(EDIT_TOOL)) return undefined;
			const place = checkoutOf(physical(ctx.cwd), realDisk);
			const app = place.kind !== "none" && ctx.isProjectTrusted() ? place.root : undefined;
			if (!(await governed(path, { trustFile: trustFile(), app, loaded: loaded() }, ctx.signal ?? new AbortController().signal))) return undefined;
			return `${path} holds standing instructions. Change it with ${EDIT_TOOL}: look, then apply; target "branch" writes to this checkout.`;
		},
	};
}

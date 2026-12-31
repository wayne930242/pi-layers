import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { inWorktree, replaceContext, startBases } from "./base.ts";
import { type ContextFile, layerContextFiles, nativeContextFiles } from "./context.ts";
import { expandHome, physical } from "./disk.ts";
import { registerEditTool } from "./edit-tool.ts";
import { describeLoads, otherRuleFiles } from "./loads.ts";
import { createServerSync } from "./mcp.ts";
import { applyToPrompt } from "./prompt.ts";
import { logicalPath } from "./resolver.ts";
import { matchRules, rulePointers, type ScopedRule, sessionRole } from "./rules.ts";
import { describe, type ResolvedEvent, type Snapshot, takeSnapshot, view } from "./snapshot.ts";
import { defaultTrustFile, trustHint } from "./trust.ts";

// The pi extension: on session start (and when the session's folder changes) it resolves the folder's layers and wires what trusted layers contribute into pi: skill and prompt folders, context
// files and rules in the system prompt, path-scoped rules on file touches, and MCP servers. It publishes the resolution on `pi-layers:resolved` and answers `pi-layers:query`.

export const RESOLVED_EVENT = "pi-layers:resolved";
export const QUERY_EVENT = "pi-layers:query";
const FILE_TOOLS = new Set(["read", "edit", "write"]);

export interface LayersOptions {
	/** The trust file; defaults to `<agent dir>/pi-layers.json`. */
	trustFile?: string;
	/** Maximum wait for the batch of closing MCP connections; defaults to five seconds. */
	disposeTimeoutMs?: number;
	/** Deadline for the whole background read, including all repositories. */
	baseTimeoutMs?: number;
	/** How long the first prompt waits for the base; 1 s. */
	promptWaitMs?: number;
	/** SDK embedders can pass the same option as DefaultResourceLoader. */
	noContextFiles?: boolean;
}

type Notify = (message: string, type?: "info" | "warning" | "error") => void;

/** The file a read/edit/write call named, normalised as pi reads it (a leading `@` dropped, `~` expanded), else undefined. */
function fileTarget(event: { toolName: string; input?: unknown; isError?: boolean }): string | undefined {
	if (event.isError === true || !FILE_TOOLS.has(event.toolName)) return undefined;
	const input = event.input as { path?: unknown; file_path?: unknown } | undefined;
	const target = typeof input?.path === "string" ? input.path : input?.file_path;
	if (typeof target !== "string" || !target) return undefined;
	return expandHome(target.startsWith("@") ? target.slice(1) : target);
}

export function createLayersExtension(options: LayersOptions = {}) {
	return function layers(pi: ExtensionAPI): void {
		let snapshot: Snapshot | undefined;
		// The context files pi loaded itself, as the last prompt showed them; until then the views estimate them.
		let loaded: ContextFile[] | undefined;
		let added: ContextFile[] | undefined;
		let bases: Promise<void> | undefined;
		let controller: AbortController | undefined;
		let staged: Snapshot | undefined;
		let timedOut = false;
		let legacy = false;
		let pending: ScopedRule[] = [];
		// Replies asked for before the first resolution, answered when it is ready.
		let waiting: Array<(resolution: ResolvedEvent) => void> = [];
		const syncServers = createServerSync(pi, options.disposeTimeoutMs);
		const told = new Set<string>();
		const editing = registerEditTool(pi, {
			trustFile: () => options.trustFile ?? defaultTrustFile(),
			loaded: () => [...loaded ?? (snapshot ? nativeContextFiles(snapshot.resolution) : []), ...added ?? []].map((file) => file.path),
		});

		const tell = (notify: Notify | undefined, key: string, message: string, type: "info" | "warning") => {
			if (told.has(key)) return;
			told.add(key);
			notify?.(message, type);
		};

		const reportMissing = (s: Snapshot, notify?: Notify) => {
			for (const [layer, paths] of s.missing) tell(notify, `missing:${layer.root}:${paths.join("\0")}`, `pi-layers: layer ${layer.name} at ${layer.root} lists paths that do not exist, so they load nothing: ${paths.join(", ")}`, "warning");
		};

		const activate = (next: Snapshot) => {
			snapshot = next;
			pending = next.rules.scoped;
			pi.events.emit(RESOLVED_EVENT, view(next, loaded));
		};

		const prepare = (disk: Snapshot, trusted: boolean, notify?: Notify, compact = false) => {
			controller?.abort();
			controller = new AbortController();
			timedOut = false;
			staged = compact ? disk : undefined;
			const read = startBases(disk, trusted, controller, options.baseTimeoutMs ?? 10_000);
			if (!read && !compact) reportMissing(disk, notify);
			const result = read ?? (compact ? Promise.resolve(disk) : undefined);
			const generation = result?.then((next) => {
				if (bases !== generation) return;
				controller = undefined;
				for (const status of next.instructions?.status ?? []) {
					if (status.includes("; using disk") && !timedOut) notify?.(`pi-layers: ${status}`, "warning");
				}
				reportMissing(next, notify);
				// Automatic compaction can continue the old prompt without before_agent_start.
				if (compact || timedOut) staged = next;
				else activate(next);
			});
			bases = generation;
		};

		const refresh = async (cwd: string, ctx: Pick<ExtensionContext, "isProjectTrusted"> & { ui?: { notify: Notify } }): Promise<Snapshot> => {
			const next = takeSnapshot(cwd, { trustFile: options.trustFile ?? defaultTrustFile(), appTrusted: ctx.isProjectTrusted() });
			const notify = ctx.ui?.notify.bind(ctx.ui);
			for (const warning of next.resolution.warnings) tell(notify, `warn:${warning.path}:${warning.message}`, `pi-layers: ${warning.path}: ${warning.message}`, "warning");
			if (next.trust.error) tell(notify, `trust:${next.trust.error}`, `pi-layers: ignored ${next.trust.file}: ${next.trust.error}`, "warning");
			for (const layer of next.untrusted) tell(notify, `untrusted:${layer.root}`, `pi-layers: layer ${layer.name} at ${layer.root} is not trusted, so nothing of it loads; to trust it, ${trustHint(next.trust, layer.logicalRoot)}`, "warning");
			await syncServers(next.servers, (key, message) => tell(notify, key, message, "warning"));
			loaded = added = undefined;
			legacy = false;
			snapshot = next;
			pending = next.rules.scoped;
			const published = view(next, loaded);
			pi.events.emit(RESOLVED_EVENT, published);
			const queued = waiting;
			waiting = [];
			for (const reply of queued) reply(published);
			prepare(next, ctx.isProjectTrusted(), notify);
			return next;
		};

		const current = (cwd: string, ctx: ExtensionContext) => (snapshot && snapshot.cwd === cwd ? snapshot : refresh(cwd, ctx));

		const unsubscribe = pi.events.on(QUERY_EVENT, (data) => {
			const reply = data !== null && typeof data === "object" ? (data as { reply?: unknown }).reply : undefined;
			if (!snapshot) {
				// Before the first session start there is nothing to answer yet; a reply waits for the resolution, a bare query is served by the resolved event that start emits.
				if (typeof reply === "function") waiting.push(reply as (resolution: ResolvedEvent) => void);
				return;
			}
			if (typeof reply === "function") reply(view(snapshot, loaded));
			else pi.events.emit(RESOLVED_EVENT, view(snapshot, loaded));
		});

		pi.on("session_start", async (_event, ctx) => {
			await refresh(ctx.cwd, ctx);
		});

		pi.on("resources_discover", async (event, ctx) => {
			const s = await current(event.cwd, ctx);
			if (s.skillPaths.length === 0 && s.promptPaths.length === 0) return undefined;
			return { skillPaths: s.skillPaths, promptPaths: s.promptPaths };
		});

		pi.on("before_agent_start", async (event, ctx) => {
			const deadline = performance.now() + (options.promptWaitMs ?? 1000);
			await current(ctx.cwd, ctx);
			if (bases && controller && !timedOut) {
				const timer = new AbortController();
				const expired = delay(deadline - performance.now(), true, { signal: timer.signal });
				if (await Promise.race([bases, expired])) {
					timedOut = true;
					ctx.ui?.notify("pi-layers: base read timeout; using disk until the base is ready", "warning");
				}
				timer.abort();
			}
			if (staged) {
				activate(staged);
				staged = undefined;
			}
			const s = snapshot!;
			const native = event.systemPromptOptions?.contextFiles;
			if (s.instructions) {
				if (!native) legacy = true;
				else {
					const original = [...native], before = event.systemPrompt;
					// The SDK exposes the list, not its switch. Infer only if no switch was supplied.
					const disabled = options.noContextFiles ?? (process.argv.includes("--no-context-files") || process.argv.includes("-nc") || (!native.length && nativeContextFiles(s.resolution).length > 0));
					replaceContext(native, s.instructions, !disabled);
					if (event.systemPromptOptions?.forceSystemPrompt === undefined && event.systemPrompt === before && JSON.stringify(native) !== JSON.stringify(original)) {
						native.splice(0, native.length, ...original);
						legacy = true;
					}
				}
			}
			loaded = (native ?? []).map(({ path, content }) => ({ path, content }));
			added = layerContextFiles(s.trusted, loaded, s.instructions);
			const files = [...added, ...s.rules.inline.map((rule) => ({ path: rule.file, content: rule.body }))];
			return applyToPrompt(event, { files, pointers: rulePointers(s.rules.scoped) });
		});

		// A rule body lives in the tool result that carried it; compaction and /tree can drop that result, so every scoped rule is armed again.
		const rearm = () => {
			pending = snapshot?.rules.scoped ?? [];
		};
		pi.on("session_compact", (_event, ctx) => {
			rearm();
			if (!bases || !snapshot) return;
			const trusted = ctx.isProjectTrusted();
			const disk = takeSnapshot(ctx.cwd, { trustFile: options.trustFile ?? defaultTrustFile(), appTrusted: trusted });
			prepare(disk, trusted, ctx.ui?.notify.bind(ctx.ui), true);
		});
		pi.on("session_tree", rearm);

		// A new turn of the conversation, and an answer to a question the agent asked.
		pi.on("input", () => editing.heard());
		pi.on("before_agent_start", () => editing.heard());

		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
			const target = fileTarget(event);
			const reason = target === undefined ? undefined : await editing.refuse(resolve(ctx.cwd, target), ctx);
			return reason === undefined ? undefined : { block: true, reason };
		});

		pi.on("tool_result", (event, ctx) => {
			if (event.toolName === "ask_user_question") editing.heard();
			if (pending.length === 0) return undefined;
			const target = fileTarget(event);
			if (target === undefined) return undefined;
			const abs = physical(resolve(ctx.cwd, target));
			const { matched, remaining } = matchRules(pending, [...new Set([abs, logicalPath(abs)])]);
			pending = remaining;
			if (matched.length === 0) return undefined;
			const added = matched.map((rule) => ({ type: "text" as const, text: `Rule ${rule.file} (${rule.label}) applies to ${target}:\n\n${rule.body}` }));
			return { content: [...event.content, ...added] };
		});

		pi.on("session_shutdown", async () => {
			bases = undefined;
			controller?.abort();
			unsubscribe();
			await syncServers(new Map());
		});

		pi.registerCommand("layers", {
			description: "Show the layers of this folder, their trust, and what each contributes",
			handler: async (_args, ctx) => {
				await current(ctx.cwd, ctx);
				await bases;
				const untrusted = !ctx.isProjectTrusted() || snapshot!.untrusted.some((layer) => layer.root === snapshot!.resolution.app?.root);
				const skipped = untrusted && inWorktree(snapshot!) ? "\n  base not read: project not trusted; using disk." : "";
				const upcoming = staged?.instructions?.status.map((status) => `\n  base (next prompt) ${status}`).join("") ?? "";
				ctx.ui.notify(describe(snapshot!, loaded) + skipped + upcoming + (legacy ? "\nThis pi keeps native context files from disk." : ""), "info");
			},
		});

		pi.registerCommand("loads", {
			description: "Show what this session has loaded: context files, rules, skills and tools (/loads <word> filters)",
			handler: async (args, ctx) => {
				const s = await current(ctx.cwd, ctx);
				const { contextFiles = [], skills = [], selectedTools } = ctx.getSystemPromptOptions();
				ctx.ui.notify(describeLoads({
					cwd: s.cwd,
					role: sessionRole(),
					native: loaded ?? contextFiles,
					added: added ?? layerContextFiles(s.trusted, contextFiles, s.instructions),
					skills,
					tools: selectedTools ?? pi.getActiveTools(),
					rules: s.rules.all,
					others: otherRuleFiles(s.cwd),
					pending,
				}, args), "info");
			},
		});
	};
}

export default createLayersExtension();

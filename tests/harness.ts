import { createLayersExtension, type LayersOptions } from "../src/index.ts";

// A minimal ExtensionAPI and ExtensionContext: enough of pi for the extension's handlers, recording what it registers, notifies and emits.

type Handler = (event: unknown, ctx: unknown) => unknown;

export interface ContextFile {
	path: string;
	content: string;
}

export interface Harness {
	/** What pi's base prompt options hold, for commands. */
	base?: Record<string, unknown>;
	/** Answers the fresh reader's call; it finds nothing unless a test says so. */
	reader: (prompt: string) => string | Promise<string>;
	/** The options of the fresh reader's last call. */
	readerOptions?: Record<string, unknown>;
	/** The tools the session has active. */
	active: string[];
	/** What the user wrote in the session. */
	said: string[];
	/** Runs a registered tool; throws what it throws. */
	tool(name: string, input: object): Promise<string>;
	notices: Array<{ message: string; type?: string }>;
	emitted: Array<{ channel: string; data: unknown }>;
	mcp: Map<string, Record<string, unknown>>;
	commands: Map<string, (args: string, ctx: unknown) => unknown>;
	start(): Promise<void>;
	discover(): Promise<{ skillPaths?: string[]; promptPaths?: string[] } | undefined>;
	/** Runs before_agent_start with pi's own context files; returns what the prompt is built from afterwards. */
	prompt(contextFiles?: ContextFile[]): Promise<{ contextFiles: ContextFile[]; append: string; systemPrompt: string }>;
	/** A read of `path`; returns the text blocks the extension added to the result. */
	read(path: string, toolName?: string): Promise<string[]>;
	fire(event: string, payload?: unknown): Promise<unknown>;
	query(): unknown;
	/** Listens on the shared event bus, as another extension would. */
	on(channel: string, listener: (data: unknown) => void): void;
	/** Emits on the shared event bus, as another extension would. */
	emit(channel: string, data: unknown): void;
	/** Runs a registered command with the session context. */
	run(name: string, args?: string): Promise<unknown>;
}

export function harness(cwd: string, options: LayersOptions, trusted = true): Harness {
	const handlers = new Map<string, Handler[]>();
	const listeners = new Map<string, Array<(data: unknown) => void>>();
	const h: Partial<Harness> = { notices: [], emitted: [], mcp: new Map(), commands: new Map(), reader: () => '{"findings":[]}', active: ["read", "edit", "write", "layers_edit"], said: [] };
	const tools = new Map<string, { execute: (id: string, input: object, signal: undefined, update: undefined, ctx: unknown) => Promise<{ content: Array<{ text: string }> }> }>();
	const pi = {
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => unknown }) => h.commands!.set(name, def.handler),
		registerTool: (tool: { name: string }) => tools.set(tool.name, tool as never),
		getActiveTools: () => h.active,
		registerMcpServer: (name: string, config: Record<string, unknown>) => h.mcp!.set(name, config),
		unregisterMcpServer: (name: string) => h.mcp!.delete(name),
		events: {
			on: (channel: string, fn: (data: unknown) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), fn]);
				return () => undefined;
			},
			emit: (channel: string, data: unknown) => {
				h.emitted!.push({ channel, data });
				for (const fn of listeners.get(channel) ?? []) fn(data);
			},
		},
	};
	const ctx = {
		cwd,
		hasUI: true,
		mode: "tui",
		isProjectTrusted: () => trusted,
		model: { id: "session-model" },
		modelRegistry: {
			streamSimple: (_model: unknown, context: { messages: Array<{ content: string }> }, options: Record<string, unknown>) => ({
				result: async () => {
					h.readerOptions = options;
					try {
						return { stopReason: "stop", content: [{ type: "text", text: await h.reader!(context.messages[0]!.content) }] };
					} catch (error) {
						return { stopReason: "error", errorMessage: (error as Error).message, content: [] };
					}
				},
			}),
		},
		sessionManager: { getBranch: () => h.said!.map((content) => ({ type: "message", message: { role: "user", content } })) },
		getSystemPromptOptions: () => ({ cwd, contextFiles: [], ...h.base }),
		ui: { notify: (message: string, type?: string) => h.notices!.push({ message, type }) },
	};
	const fire = async (event: string, payload: unknown = {}) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = (await handler({ type: event, ...(payload as object) }, ctx)) ?? result;
		return result;
	};
	createLayersExtension(options)(pi as never);
	h.fire = fire;
	h.tool = async (name, input) => (await tools.get(name)!.execute("t1", input, undefined, undefined, ctx)).content.map((block) => block.text).join("\n");
	h.start = async () => void (await fire("session_start", { reason: "startup" }));
	h.discover = async () => (await fire("resources_discover", { cwd, reason: "startup" })) as { skillPaths?: string[]; promptPaths?: string[] } | undefined;
	h.prompt = async (contextFiles = []) => {
		const options = { cwd, contextFiles: contextFiles.map((f) => ({ ...f })), appendSystemPrompt: "" };
		const render = () => [...options.contextFiles.map((f) => `<file ${f.path}>\n${f.content}`), options.appendSystemPrompt].join("\n");
		let systemPrompt = render();
		for (const handler of handlers.get("before_agent_start") ?? []) {
			const event = { type: "before_agent_start", messageType: "user", prompt: "hi", systemPromptOptions: options, get systemPrompt() { return render(); } };
			const out = (await handler(event, ctx)) as { systemPrompt?: string } | undefined;
			systemPrompt = out?.systemPrompt ?? render();
		}
		return { contextFiles: options.contextFiles, append: options.appendSystemPrompt, systemPrompt };
	};
	h.read = async (path: string, toolName = "read") => {
		const content = [{ type: "text", text: "file body" }];
		const out = (await fire("tool_result", { toolName, toolCallId: "t1", input: { path }, content, isError: false })) as { content?: Array<{ text: string }> } | undefined;
		return (out?.content ?? content).slice(1).map((block) => block.text);
	};
	h.on = pi.events.on;
	h.emit = (channel: string, data: unknown) => pi.events.emit(channel, data);
	h.run = async (name: string, args = "") => h.commands!.get(name)?.(args, ctx);
	h.query = () => {
		let answer: unknown;
		pi.events.emit("pi-layers:query", { reply: (resolution: unknown) => (answer = resolution) });
		return answer;
	};
	return h as Harness;
}

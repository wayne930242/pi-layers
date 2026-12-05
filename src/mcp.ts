import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import type { Snapshot } from "./snapshot.ts";

interface RegistrationRequest {
	version: 1;
	name: string;
	definition: Record<string, unknown>;
	result?: { ok: true; registration: { dispose(): Promise<void> } } | { ok: false; error: Error };
}

type Dispose = () => void | Promise<void>;
const DISPOSE_TIMEOUT_MS = 5_000;

async function disposeWithin(dispose: Dispose, timeoutMs: number): Promise<void> {
	const closing = dispose();
	if (closing === undefined) return;
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([closing, new Promise<void>((done) => { timer = setTimeout(done, timeoutMs); })]);
	} finally {
		clearTimeout(timer);
	}
}

function register(pi: ExtensionAPI, name: string, config: Record<string, unknown>): Dispose {
	const definition = config.enabled === false || config.exposure === "hidden" ? { ...config, disabled: true } : config;
	const request: RegistrationRequest = { version: 1, name, definition };
	pi.events.emit("pi-mcp-adapter:runtime-register:v1", request);
	const result = request.result;
	if (result !== undefined) {
		if (!result.ok) throw result.error;
		return () => result.registration.dispose();
	}
	pi.registerMcpServer(name, config as unknown as McpServerConfig);
	return () => { pi.unregisterMcpServer(name); };
}

/** Reconcile only registrations owned by this extension. An empty desired set releases them all. */
export function createServerSync(pi: ExtensionAPI, disposeTimeoutMs = DISPOSE_TIMEOUT_MS) {
	const registered = new Map<string, { config: Record<string, unknown>; dispose: Dispose }>();
	let settled = Promise.resolve();
	return (servers: Snapshot["servers"], warn?: (key: string, message: string) => void): Promise<void> => {
		const reconcile = async () => {
			for (const [name, registration] of registered) {
				if (isDeepStrictEqual(registration.config, servers.get(name)?.config)) continue;
				try {
					await disposeWithin(registration.dispose, disposeTimeoutMs);
				} catch {
					// Already gone with the runtime.
				}
				registered.delete(name);
			}
			for (const [name, { layer, config }] of servers) {
				if (registered.has(name)) continue;
				try {
					registered.set(name, { config, dispose: register(pi, name, config) });
				} catch (error) {
					warn?.(`mcp:${layer.root}:${name}`, `pi-layers: layer ${layer.name} could not register MCP server "${name}": ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		};
		// Refresh and shutdown may overlap while a previous connection is closing.
		settled = settled.then(reconcile, reconcile);
		return settled;
	};
}

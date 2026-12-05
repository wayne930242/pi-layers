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

function register(pi: ExtensionAPI, name: string, config: Record<string, unknown>): Dispose {
	const request: RegistrationRequest = { version: 1, name, definition: config };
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
export function createServerSync(pi: ExtensionAPI) {
	const registered = new Map<string, { config: Record<string, unknown>; dispose: Dispose }>();
	let settled = Promise.resolve();
	return (servers: Snapshot["servers"], warn?: (key: string, message: string) => void): Promise<void> => {
		const reconcile = async () => {
			for (const [name, registration] of registered) {
				if (isDeepStrictEqual(registration.config, servers.get(name)?.config)) continue;
				try {
					await registration.dispose();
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

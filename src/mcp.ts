import type { ExtensionAPI, McpServerConfig } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { adapterDefinition } from "./mcp-definition.ts";
import type { Snapshot } from "./snapshot.ts";

interface RegistrationRequest {
	version: 1;
	name: string;
	definition: Record<string, unknown>;
	result?: { ok: true; registration: { dispose(): Promise<void> } } | { ok: false; error: Error };
}

type Dispose = () => void | Promise<void>;
const DISPOSE_TIMEOUT_MS = 5_000;

async function disposeWithin(disposals: Dispose[], timeoutMs: number): Promise<void> {
	if (!disposals.length) return;
	const closing = Promise.all(disposals.map(async (dispose) => {
		try {
			await dispose();
		} catch {
			// Already gone with the runtime; still wait for the other connections.
		}
	}));
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([closing, new Promise<void>((done) => { timer = setTimeout(done, timeoutMs); })]);
	} finally {
		clearTimeout(timer);
	}
}

function adapterNameTaken(error: Error, name: string): boolean {
	if (!(error instanceof Error)) return false;
	if ("code" in error) return error.code === "MCP_SERVER_ALREADY_REGISTERED" && "serverName" in error && error.serverName === name;
	// pi-mcp-adapter 7.0.1 reports a plain Error on the v1 registration response.
	return !("serverName" in error) && error.message === `MCP server "${name}" is already registered`;
}

function register(pi: ExtensionAPI, name: string, config: Record<string, unknown>): Dispose | undefined {
	const request: RegistrationRequest = { version: 1, name, definition: adapterDefinition(config) };
	pi.events.emit("pi-mcp-adapter:runtime-register:v1", request);
	const result = request.result;
	if (result !== undefined) {
		if (result.ok === true) return () => result.registration.dispose();
		if (result.ok === false && adapterNameTaken(result.error, name)) return undefined;
		throw result.error;
	}
	if (pi.getMcpServers().some((server) => server.name === name)) return undefined;
	pi.registerMcpServer(name, config as unknown as McpServerConfig);
	return () => { pi.unregisterMcpServer(name); };
}

/** Reconcile only registrations owned by this extension. An empty desired set releases them all. */
export function createServerSync(pi: ExtensionAPI, disposeTimeoutMs = DISPOSE_TIMEOUT_MS) {
	const registered = new Map<string, { config: Record<string, unknown>; dispose: Dispose }>();
	let settled = Promise.resolve();
	return (servers: Snapshot["servers"], warn?: (key: string, message: string) => void): Promise<void> => {
		const reconcile = async () => {
			const disposals: Dispose[] = [];
			for (const [name, registration] of registered) {
				if (isDeepStrictEqual(registration.config, servers.get(name)?.config)) continue;
				disposals.push(registration.dispose);
				registered.delete(name);
			}
			await disposeWithin(disposals, disposeTimeoutMs);
			for (const [name, { layer, config }] of servers) {
				if (registered.has(name)) continue;
				try {
					const dispose = register(pi, name, config);
					if (dispose) registered.set(name, { config, dispose });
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

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { harness } from "./harness.ts";

const registerEvent = "pi-mcp-adapter:runtime-register:v1";
interface Request {
	version: number;
	name: string;
	definition: Record<string, unknown>;
	result?: { ok: true; registration: { dispose(): Promise<void> } } | { ok: false; error: Error };
}

function fixture(t: TestContext, disposeTimeoutMs?: number) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-layers-mcp-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".pi"));
	const trustFile = join(root, "trust.json");
	writeFileSync(trustFile, JSON.stringify({ trusted: [root] }));
	const servers = (mcpServers: Record<string, unknown>) => writeFileSync(join(root, ".pi", "layer.json"), JSON.stringify({ name: "shared", mcpServers }));
	return { h: harness(root, { trustFile, disposeTimeoutMs }), root, servers };
}

test("the adapter gets the full HTTP definition and owns its registration until shutdown", async (t) => {
	const { h, servers } = fixture(t);
	const definition = { url: "https://example.test/mcp", auth: "bearer", bearerToken: "test-only", requestHeadersCommand: { command: "headers", args: ["--json"] }, directTools: ["find"] };
	servers({ search: definition });
	const requests: unknown[] = [];
	let disposed = 0;
	h.on(registerEvent, (data) => {
		const request = data as Request;
		requests.push({ ...request });
		request.result = { ok: true, registration: { async dispose() { await new Promise<void>((done) => setImmediate(done)); ++disposed; } } };
	});
	await h.start();
	servers({ search: Object.fromEntries(Object.entries(definition).reverse()) });
	await h.start();
	assert.deepEqual(requests, [{ version: 1, name: "search", definition }]);
	assert.equal(h.mcp.size, 0);
	assert.equal(disposed, 0);
	await h.fire("session_shutdown");
	assert.equal(disposed, 1);
	await h.fire("session_shutdown");
	assert.equal(disposed, 1);
});

for (const [label, setting] of [["enabled: false", { enabled: false }], ['exposure: "hidden"', { exposure: "hidden" }]] as const) {
	test(`${label} disables the adapter definition without changing the pi fallback`, async (t) => {
		const { h, servers } = fixture(t);
		const definition = { url: "https://example.test/mcp", ...setting, disabled: false, requestHeadersCommand: { command: "headers" } };
		servers({ search: definition });
		await h.start();
		assert.deepEqual(h.mcp.get("search"), definition);
		await h.fire("session_shutdown");

		let received: unknown;
		h.on(registerEvent, (data) => {
			const request = data as Request;
			received = request.definition;
			request.result = { ok: true, registration: { dispose: async () => {} } };
		});
		await h.start();
		assert.deepEqual(received, { ...definition, disabled: true });
	});
}

test("changed or removed adapter servers finish disposal before refresh returns or replaces them", async (t) => {
	const { h, servers, root } = fixture(t);
	const calls: string[] = [];
	h.on(registerEvent, (data) => {
		const request = data as Request;
		const command = String(request.definition.command);
		calls.push(`register ${command} at ${request.definition.cwd}`);
		request.result = { ok: true, registration: { async dispose() { await new Promise<void>((done) => setImmediate(done)); calls.push(`disposed ${command}`); } } };
	});
	servers({ tools: { command: "first" } });
	await h.start();
	servers({ tools: { command: "second" } });
	await h.start();
	servers({});
	await h.start();
	assert.deepEqual(calls, [`register first at ${root}`, "disposed first", `register second at ${root}`, "disposed second"]);
});

test("a stuck disposal cannot hold up replacement or shutdown", { timeout: 1500 }, async (t) => {
	const { h, servers } = fixture(t, 10);
	const calls: string[] = [];
	h.on(registerEvent, (data) => {
		const request = data as Request;
		const command = String(request.definition.command);
		calls.push(`register ${command}`);
		request.result = { ok: true, registration: { dispose() {
			calls.push(`dispose ${command}`);
			return new Promise<void>(() => {});
		} } };
	});
	servers({ tools: { command: "old" } });
	await h.start();
	servers({ tools: { command: "new" } });
	await h.start();
	await h.fire("session_shutdown");
	assert.deepEqual(calls, ["register old", "dispose old", "register new", "dispose new"]);
});

test("shutdown during replacement also disposes the replacement", async (t) => {
	const { h, servers } = fixture(t);
	const disposed: string[] = [];
	const disposing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	h.on(registerEvent, (data) => {
		const request = data as Request;
		const command = String(request.definition.command);
		request.result = { ok: true, registration: { async dispose() {
			if (command === "old") { disposing.resolve(); await release.promise; }
			disposed.push(command);
		} } };
	});
	servers({ tools: { command: "old" } });
	await h.start();
	servers({ tools: { command: "new" } });
	const refresh = h.start();
	await disposing.promise;
	const shutdown = h.fire("session_shutdown");
	release.resolve();
	await Promise.all([refresh, shutdown]);
	assert.deepEqual(disposed, ["old", "new"]);
});

test("no adapter response uses pi and leaves unchanged registrations alone", async (t) => {
	const { h, servers, root } = fixture(t);
	const register = t.mock.method(h.mcp, "set");
	const unregister = t.mock.method(h.mcp, "delete");
	servers({ tools: { command: "one" } });
	await h.start();
	await h.start();
	assert.equal(register.mock.callCount(), 1);
	assert.deepEqual(h.mcp.get("tools"), { command: "one", cwd: root });
	servers({ tools: { command: "two" } });
	await h.start();
	assert.equal(unregister.mock.callCount(), 1);
	assert.equal(register.mock.callCount(), 2);
	assert.deepEqual(h.mcp.get("tools"), { command: "two", cwd: root });
	await h.fire("session_shutdown");
	assert.equal(h.mcp.size, 0);
});

test("adapter rejection warns once and never falls back to pi", async (t) => {
	const { h, servers } = fixture(t);
	servers({ tools: { command: "node" } });
	h.on(registerEvent, (data) => { (data as Request).result = { ok: false, error: new Error("already registered") }; });
	await h.start();
	await h.start();
	assert.equal(h.mcp.size, 0);
	assert.deepEqual(h.notices, [{ type: "warning", message: 'pi-layers: layer shared could not register MCP server "tools": already registered' }]);
});

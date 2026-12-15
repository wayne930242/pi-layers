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
		assert.deepEqual(received, { url: definition.url, disabled: true, requestHeadersCommand: definition.requestHeadersCommand });
	});
}

function acceptDefinitions(h: ReturnType<typeof harness>) {
	const definitions = new Map<string, Request["definition"]>();
	h.on(registerEvent, (data) => {
		const request = data as Request;
		definitions.set(request.name, request.definition);
		request.result = { ok: true, registration: { dispose: async () => {} } };
	});
	return definitions;
}

test("Pi exposure, timeout and transport fields translate without dropping adapter fields", async (t) => {
	const { h, servers, root } = fixture(t);
	const seen = acceptDefinitions(h);
	servers({
		tools: { type: "streamable-http", url: "https://example.test", timeout: 1.1236, toolExposure: { private: "hidden", search: "direct" }, directTools: ["list"] },
		native: { type: "stdio", command: "node", timeout: 8, requestTimeoutMs: 140, excludeTools: ["internal", "private"], toolExposure: { private: "hidden", archive: "hidden", summary: "deferred" } },
	});
	await h.start();
	assert.deepEqual(seen.get("tools"), { url: "https://example.test", requestTimeoutMs: 1124, excludeTools: ["private"], directTools: ["list"] });
	assert.deepEqual(seen.get("native"), { command: "node", cwd: root, requestTimeoutMs: 140, excludeTools: ["internal", "private", "archive"] });
});

for (const [field, invalid] of Object.entries({ exposure: "Hidden", toolExposure: { archive: "Hidden" }, enabled: "false" })) {
	test(`invalid ${field} refuses registration and warns once`, async (t) => {
		const { h, servers } = fixture(t);
		const seen = acceptDefinitions(h);
		servers({ docs: { command: "docs", excludeTools: ["internal"], [field]: invalid } });
		await h.start();
		await h.start();
		assert.equal(seen.size, 0);
		assert.equal(h.mcp.size, 0);
		assert.deepEqual(h.notices.map(({ type }) => type), ["warning"]);
		assert.ok(h.notices[0]!.message.includes(field));
	});
}

test("Pi OAuth callbacks follow loopback URL and port rules; an adapter redirectUri wins", async (t) => {
	const { h, servers } = fixture(t);
	const seen = acceptDefinitions(h);
	const url = "https://example.test";
	const entries = [
		[{ callbackPort: 8011 }, "http://127.0.0.1:8011/callback"],
		[{ callbackUrl: "http://localhost/finish", callbackPort: 8111 }, "http://localhost:8111/finish"],
		[{ callbackUrl: "http://[::1]/finish" }, "http://[::1]:{port}/finish"],
		[{ callbackUrl: "http://localhost:8111", callbackPort: 8111 }, "http://localhost:8111"],
		[{ callbackPort: 8111, redirectUri: "http://localhost:8999/native" }, "http://localhost:8999/native"],
	] as const;
	servers(Object.fromEntries(entries.map(([fields], i) => [String(i), { url, type: "http", oauth: { ...fields, clientId: "test", extra: true } }])));
	await h.start();
	for (const [i, [, redirectUri]] of entries.entries()) assert.deepEqual(seen.get(String(i)), { url, oauth: { clientId: "test", extra: true, redirectUri } });
});

test("SSE and invalid Pi callback ports warn once and do not register", async (t) => {
	const { h, servers } = fixture(t);
	const seen = acceptDefinitions(h);
	servers({ legacy: { type: "sse", url: "https://example.test" }, bad: { url: "https://example.test", oauth: { callbackPort: 9001, callbackUrl: "http://localhost:9002/x" } } });
	await h.start();
	await h.start();
	assert.equal(seen.size, 0);
	assert.equal(h.mcp.size, 0);
	assert.deepEqual(h.notices.map(({ type }) => type), ["warning", "warning"]);
	assert.match(h.notices[0]!.message, /legacy.*SSE/);
	assert.match(h.notices[1]!.message, /bad.*different ports/);
});

test("header helper paths resolve from their layer, not the session directory", async (t) => {
	const { servers, root } = fixture(t);
	const child = join(root, "child");
	mkdirSync(child);
	const h = harness(child, { trustFile: join(root, "trust.json") });
	const seen = acceptDefinitions(h);
	const helpers = ["./bin/header", "../bin/header", "bin/header", "header", "${HOME}/bin/header", "$env:X/bin/header", "{env:X}/bin/header", "${X:-./bin}/header", join(root, "absolute")];
	const args = ["--file", "./headers.json"];
	servers(Object.fromEntries(helpers.map((command, i) => [String(i), { url: "https://example.test", requestHeadersCommand: { command, args } }])));
	await h.start();
	const expected = [join(root, "bin/header"), join(root, "../bin/header"), join(root, "bin/header"), ...helpers.slice(3)];
	for (const [i, command] of expected.entries()) assert.deepEqual(seen.get(String(i))?.requestHeadersCommand, { command, args });
});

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

test("two stuck disposals share a single deadline", async (t) => {
	const { h, servers } = fixture(t, 100);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const closing: string[] = [];
	h.on(registerEvent, (data) => {
		const request = data as Request;
		request.result = { ok: true, registration: { dispose() {
			closing.push(request.name);
			return new Promise<void>(() => {});
		} } };
	});
	servers({ one: { command: "one" }, two: { command: "two" } });
	await h.start();
	let finished = false;
	const shutdown = h.fire("session_shutdown").then(() => { finished = true; });
	await new Promise<void>((done) => setImmediate(done));
	assert.deepEqual(closing, ["one", "two"]);
	assert.equal(finished, false);
	t.mock.timers.tick(100);
	await new Promise<void>((done) => setImmediate(done));
	assert.equal(finished, true);
	await shutdown;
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

const collisionCode = "MCP_SERVER_ALREADY_REGISTERED";
const legacyMessage = 'MCP server "tools" is already registered';

for (const [version, error] of [
	["typed", Object.assign(new Error("name taken"), { code: collisionCode, serverName: "tools" })],
	["7.0.1", new Error(legacyMessage)],
] as const) {
	test(`${version} adapter collision leaves ownership alone and retries the current definition on refresh`, async (t) => {
		const { h, servers } = fixture(t);
		let owner: string | undefined = "foreign";
		const disposed: string[] = [];
		h.on(registerEvent, (data) => {
			const request = data as Request;
			if (owner) {
				request.result = { ok: false, error };
				return;
			}
			const command = String(request.definition.command);
			owner = command;
			request.result = { ok: true, registration: { async dispose() { disposed.push(command); owner = undefined; } } };
		});
		servers({ tools: { command: "first" } });
		await h.start();
		servers({ tools: { command: "second" } });
		await h.start();
		assert.equal(h.mcp.size, 0);
		await h.fire("session_shutdown");
		assert.equal(owner, "foreign");
		assert.deepEqual(h.notices, []);

		await h.start();
		owner = undefined;
		await h.start();
		assert.equal(owner, "second");
		await h.fire("session_shutdown");
		assert.deepEqual(disposed, ["second"]);
	});
}

test("a native registration survives identical and changed layer definitions and shutdown", async (t) => {
	const { h, servers, root } = fixture(t);
	const foreign = { command: "first", cwd: root };
	h.mcp.set("tools", foreign);
	const unregister = t.mock.method(h.mcp, "delete");
	servers({ tools: { command: "first" } });
	await h.start();
	assert.strictEqual(h.mcp.get("tools"), foreign);
	servers({ tools: { command: "second" } });
	await h.start();
	await h.fire("session_shutdown");
	assert.equal(unregister.mock.callCount(), 0);
	assert.strictEqual(h.mcp.get("tools"), foreign);
	assert.deepEqual(h.notices, []);

	await h.start();
	h.mcp.delete("tools");
	await h.start();
	assert.deepEqual(h.mcp.get("tools"), { command: "second", cwd: root });
	await h.fire("session_shutdown");
	assert.equal(h.mcp.size, 0);
});

test("adapter errors with contradictory or incomplete metadata or similar text still warn", async (t) => {
	const { h, servers } = fixture(t);
	const errors = new Map([
		["tools", Object.assign(new Error(legacyMessage), { code: collisionCode, serverName: "other" })],
		["auth", Object.assign(new Error('MCP server "auth" is already registered'), { code: "DENIED", serverName: "auth" })],
		["missing", Object.assign(new Error('MCP server "missing" is already registered'), { code: collisionCode })],
		["other", new Error(legacyMessage)],
		["suffix", new Error('MCP server "suffix" is already registered but unavailable')],
	]);
	servers(Object.fromEntries([...errors.keys()].map((name) => [name, { command: "node" }])));
	h.on(registerEvent, (data) => {
		const request = data as Request;
		request.result = { ok: false, error: errors.get(request.name)! };
	});
	await h.start();
	assert.equal(h.mcp.size, 0);
	assert.deepEqual(h.notices.map(({ message }) => message), [...errors].map(([name, error]) =>
		`pi-layers: layer shared could not register MCP server "${name}": ${error.message}`));
});

test("a native failure with the adapter's legacy message still warns", async (t) => {
	const { h, servers } = fixture(t);
	servers({ tools: { command: "node" } });
	t.mock.method(h.mcp, "set", () => { throw new Error(legacyMessage); });
	await h.start();
	assert.deepEqual(h.notices, [{ type: "warning", message: `pi-layers: layer shared could not register MCP server "tools": ${legacyMessage}` }]);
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

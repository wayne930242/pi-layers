import { isRecord } from "./layer-config.ts";

const PI_EXPOSURES = ["codemode", "codemode-deferred", "deferred", "direct", "hidden"];
const isExposure = (value: unknown) => typeof value === "string" && PI_EXPOSURES.includes(value);

/** Pi inserts its callbackPort or a free port when the callback URL has no port of its own. */
function adapterOAuth({ callbackPort, callbackUrl, ...oauth }: Record<string, unknown>): Record<string, unknown> {
	if (oauth.redirectUri !== undefined) return oauth;
	if (callbackPort !== undefined && (typeof callbackPort !== "number" || !Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535)) {
		throw new Error("oauth.callbackPort must be a port number");
	}
	if (callbackUrl !== undefined) {
		const url = typeof callbackUrl === "string" ? URL.parse(callbackUrl) : null;
		if (!url || url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.search || url.hash) {
			throw new Error("oauth.callbackUrl must be a loopback HTTP URL without query or fragment");
		}
		if (url.port && callbackPort !== undefined && Number(url.port) !== callbackPort) throw new Error("oauth.callbackUrl and oauth.callbackPort name different ports");
		oauth.redirectUri = url.port ? callbackUrl : `http://${url.hostname}:${callbackPort ?? "{port}"}${url.pathname}`;
	} else if (callbackPort !== undefined) {
		oauth.redirectUri = `http://127.0.0.1:${callbackPort}/callback`;
	}
	return oauth;
}

/** Translate Pi-only settings while retaining the adapter's native fields. Runtime servers get no direct tools. */
export function adapterDefinition({ type, enabled, exposure, toolExposure, timeout, ...definition }: Record<string, unknown>): Record<string, unknown> {
	if (type === "sse") throw new Error("legacy SSE transport is not supported; use the streamable HTTP URL");
	if (type !== undefined && type !== "stdio" && type !== "http" && type !== "streamable-http") throw new Error("unsupported MCP transport type");
	if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
	if (exposure !== undefined && !isExposure(exposure)) throw new Error(`exposure must be one of ${PI_EXPOSURES.join(", ")}`);
	if (enabled === false || exposure === "hidden") definition.disabled = true;
	if (timeout !== undefined && definition.requestTimeoutMs === undefined) {
		if (typeof timeout !== "number" || !(timeout > 0)) throw new Error("timeout must be a positive number of seconds");
		definition.requestTimeoutMs = Math.round(timeout * 1000);
	}
	if (toolExposure !== undefined) {
		if (!isRecord(toolExposure) || !Object.values(toolExposure).every(isExposure)) throw new Error(`toolExposure must map tool names to one of ${PI_EXPOSURES.join(", ")}`);
		const hidden = Object.keys(toolExposure).filter((tool) => toolExposure[tool] === "hidden");
		if (hidden.length) {
			const existing = definition.excludeTools === undefined ? [] : definition.excludeTools;
			if (!Array.isArray(existing) || !existing.every((tool) => typeof tool === "string")) throw new Error("excludeTools must be a list of tool names or patterns");
			definition.excludeTools = [...new Set([...existing, ...hidden])];
		}
	}
	if (isRecord(definition.oauth)) definition.oauth = adapterOAuth(definition.oauth);
	return definition;
}

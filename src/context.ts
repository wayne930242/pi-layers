import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Instructions } from "./base.ts";
import { realDisk } from "./disk.ts";
import { DEFAULT_RULES, isRecord } from "./layer-config.ts";
import type { Layer, Resolution } from "./resolver.ts";
import type { RuleSource } from "./rules.ts";

// What trusted layers contribute: skill and prompt folders, context files, rules folders and MCP servers, each computed from a resolution and the trust decision.

export interface ContextFile {
	path: string;
	content: string;
}

const realOr = (path: string): string => {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
};

const existing = (layer: Layer, paths: readonly string[]): string[] => paths.map((path) => join(layer.root, path)).filter((path) => existsSync(path));

/** The paths a layer's `layer.json` lists itself that are not there, absolute, in field order (skills, prompts, rules, context). Defaults it did not list are not reported. */
export function missingPaths(layer: Layer, context?: Map<string, string | undefined>, rules?: Map<string, ReadonlyMap<string, unknown>>): string[] {
	const missing = layer.config.declared.flatMap((field) => layer.config[field].map((name) => join(layer.root, name)).filter((path) => {
		if (field === "context" && context?.has(path)) return context.get(path) === undefined;
		if (field === "rules" && rules?.get(path)?.size) return false;
		return !existsSync(path);
	}));
	return [...new Set(missing)];
}

/** Folders pi already scans for this working folder: `.pi/skills` in it and `.agents/skills` from it up to its checkout root. A layer listing one of them adds nothing. */
function nativeSkillDirs(resolution: Resolution): Set<string> {
	const { physical, checkoutRoot } = resolution.location;
	const dirs = new Set([join(physical, ".pi", "skills")]);
	for (let dir = physical; ; dir = dirname(dir)) {
		dirs.add(join(dir, ".agents", "skills"));
		if (dir === checkoutRoot || dirname(dir) === dir) break;
	}
	return new Set([...dirs].map(realOr));
}

/**
 * The skill and prompt folders of trusted layers, inner layer first, without folders pi already scans. pi keeps the first skill or prompt of a name it meets and reports the rest as collisions, so
 * this order makes the inner layer win, as for MCP servers.
 */
export function resourcePaths(resolution: Resolution, trusted: readonly Layer[]): { skillPaths: string[]; promptPaths: string[] } {
	const native = nativeSkillDirs(resolution);
	const innerFirst = [...trusted].reverse();
	const skillPaths = innerFirst.flatMap((layer) => existing(layer, layer.config.skills)).filter((path) => !native.has(realOr(path)));
	const promptPaths = innerFirst.flatMap((layer) => existing(layer, layer.config.prompts)).filter((path) => realOr(path) !== realOr(join(resolution.location.physical, ".pi", "prompts")));
	return { skillPaths: [...new Set(skillPaths)], promptPaths: [...new Set(promptPaths)] };
}

/** The context files pi loads itself for a working folder, as far as pi-layers can tell before a prompt shows the real list: `AGENTS.md`, else `CLAUDE.md`, in the folder and each parent. */
export function nativeContextFiles(resolution: Resolution): ContextFile[] {
	const out: ContextFile[] = [];
	for (let dir = resolution.location.physical; ; dir = dirname(dir)) {
		const found = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"].map((name) => join(dir, name)).find((path) => realDisk.kind(path) === "file");
		if (found) out.push({ path: found, content: "" });
		if (dirname(dir) === dir) return out;
	}
}

/** The context files of trusted layers that pi has not loaded itself, each titled with its layer. */
export function layerContextFiles(trusted: readonly Layer[], loaded: readonly ContextFile[], instructions?: Instructions): ContextFile[] {
	const effective = instructions?.context;
	const identity = (path: string) => instructions?.keys.get(path) ?? realOr(path);
	const have = new Set(loaded.map((file) => identity(file.path)));
	const out: ContextFile[] = [];
	for (const layer of trusted) {
		for (const path of layer.config.context.map((name) => join(layer.root, name))) {
			const real = identity(path);
			if (have.has(real)) continue;
			const text = effective?.has(path) ? effective.get(path) : realDisk.read(path);
			if (text === undefined) continue;
			have.add(real);
			const content = text.trim();
			out.push({ path, content: `# Layer ${layer.name} instructions (${path})\n\n${content}` });
		}
	}
	return out;
}

/** Where rules come from, outer first: each trusted layer, then the working folder's own checkout (its `.agents/rules`, no layer.json needed) when `appTrusted` and the checkout root is not an untrusted layer. */
export function ruleSources(resolution: Resolution, trusted: readonly Layer[], appTrusted: boolean): RuleSource[] {
	const sources: RuleSource[] = trusted.map((layer) => ({ label: `layer ${layer.name}`, root: layer.root, logicalRoot: layer.logicalRoot, dirs: layer.config.rules.map((dir) => join(layer.root, dir)) }));
	const app = resolution.app;
	// A checkout root that is itself an untrusted layer contributes nothing: its rules folder is the layer's, and the untrusted notice says nothing of it loads.
	const untrustedRoot = app !== undefined && resolution.layers.some((layer) => layer.root === app.root && !trusted.includes(layer));
	if (app && appTrusted && !untrustedRoot) sources.push({ label: `repository ${app.name}`, root: app.root, logicalRoot: app.logicalRoot, dirs: DEFAULT_RULES.map((dir) => join(app.root, dir)) });
	return sources;
}

/** The MCP servers of trusted layers, inner layers replacing outer ones of the same name. A stdio server runs in its layer root unless it names a `cwd`; a relative `cwd` is relative to the layer root. */
export function layerServers(trusted: readonly Layer[]): Map<string, { layer: Layer; config: Record<string, unknown> }> {
	const out = new Map<string, { layer: Layer; config: Record<string, unknown> }>();
	for (const layer of trusted) {
		for (const [name, server] of Object.entries(layer.config.mcpServers)) {
			const config = { ...server };
			if (typeof config.cwd === "string") config.cwd = isAbsolute(config.cwd) || config.cwd.startsWith("~") ? config.cwd : resolve(layer.root, config.cwd);
			else if (typeof config.command === "string") config.cwd = layer.root;
			const helper = config.requestHeadersCommand;
			if (isRecord(helper) && typeof helper.command === "string") {
				const command = helper.command;
				// Leave bare names and leading environment references to the adapter.
				const envReference = ["${", "$env:", "{env:"].some((prefix) => command.startsWith(prefix));
				if (!isAbsolute(command) && !envReference && (command.includes("/") || command.includes(sep))) {
					config.requestHeadersCommand = { ...helper, command: resolve(layer.root, command) };
				}
			}
			out.set(name, { layer, config });
		}
	}
	return out;
}

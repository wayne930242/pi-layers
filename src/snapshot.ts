import { join } from "node:path";
import type { Instructions } from "./base.ts";
import { type ContextFile, layerContextFiles, layerServers, missingPaths, nativeContextFiles, resourcePaths, ruleSources } from "./context.ts";
import type { Disk } from "./disk.ts";
import { type Layer, type Resolution, resolveLayers } from "./resolver.ts";
import { distinctDirs, loadRules, type RuleSet } from "./rules.ts";
import { isTrusted, readTrust, type TrustList } from "./trust.ts";

// Everything one working folder gets from its layers, computed once per session start (or cwd change) from the resolution and the trust file, plus the views other code shows or publishes.

export interface Snapshot {
	instructions?: Instructions;
	cwd: string;
	resolution: Resolution;
	trust: TrustList;
	trusted: Layer[];
	untrusted: Layer[];
	skillPaths: string[];
	promptPaths: string[];
	ruleDirs: string[];
	rules: RuleSet;
	servers: Map<string, { layer: Layer; config: Record<string, unknown> }>;
	/** Per trusted layer, the listed paths that are not there; layers with none are absent. */
	missing: Map<Layer, string[]>;
}

export interface SnapshotOptions {
	trustFile: string;
	disk?: Disk;
	/** Whether the working folder's own checkout may contribute its `.agents/rules` (pi's project trust). */
	appTrusted: boolean;
}

export function takeSnapshot(cwd: string, options: SnapshotOptions): Snapshot {
	const resolution = resolveLayers(cwd, options.disk ? { disk: options.disk } : {});
	const trust = readTrust(options.trustFile, options.disk);
	const trusted = resolution.layers.filter((layer) => isTrusted(trust, layer.root, layer.logicalRoot));
	const untrusted = resolution.layers.filter((layer) => !trusted.includes(layer));
	const sources = ruleSources(resolution, trusted, options.appTrusted);
	// Discovery precedes the base read. Never register another checkout's resources
	// for the app: only the inner checkout's disk can supply them.
	const app = resolution.app;
	const resources = trusted.filter((layer) => layer.logicalRoot !== app?.logicalRoot || layer.root === app.root);
	return {
		cwd,
		resolution,
		trust,
		trusted,
		untrusted,
		...resourcePaths(resolution, resources),
		ruleDirs: distinctDirs(sources.flatMap((source) => source.dirs)),
		rules: loadRules(sources),
		servers: layerServers(resources),
		missing: new Map(trusted.map((layer) => [layer, missingPaths(layer)] as const).filter(([, paths]) => paths.length > 0)),
	};
}

export interface LayerView {
	name: string;
	root: string;
	logicalRoot: string;
	viaLogical: boolean;
	trusted: boolean;
	/** Paths the layer lists that are not there; empty for an untrusted layer, which is not checked. */
	missing: string[];
	contributes: { skills: string[]; prompts: string[]; context: string[]; rules: string[]; mcpServers: string[] };
}

/** What `pi-layers:resolved` carries and `pi-layers:query` answers: plain data, outermost layer first. */
export interface ResolvedEvent {
	cwd: string;
	location: Resolution["location"];
	layers: LayerView[];
	/** Effective files, including stream rules, with frontmatter intact. */
	rules: { path: string; text: string }[];
	/** Absolute folders of trusted rule sources, outermost first. */
	ruleDirs: string[];
	warnings: Resolution["warnings"];
	trustFile: string;
}

/** `loaded` is what pi loaded itself, from the last prompt; before one, pi-layers' estimate of it. Context is reported by the same function that injects it. */
export function view(snapshot: Snapshot, loaded: readonly ContextFile[] = nativeContextFiles(snapshot.resolution)): ResolvedEvent {
	const rules = [...snapshot.rules.inline, ...snapshot.rules.scoped];
	const injected = layerContextFiles(snapshot.trusted, loaded, snapshot.instructions).map((file) => file.path);
	const layers = snapshot.resolution.layers.map((layer): LayerView => {
		const trusted = snapshot.trusted.includes(layer);
		const mine = (paths: string[], declared: string[]) => (trusted ? paths.filter((path) => declared.some((entry) => join(layer.root, entry) === path)) : []);
		return {
			name: layer.name,
			root: layer.root,
			logicalRoot: layer.logicalRoot,
			viaLogical: layer.viaLogical,
			trusted,
			missing: snapshot.missing.get(layer) ?? [],
			contributes: {
				skills: mine(snapshot.skillPaths, layer.config.skills),
				prompts: mine(snapshot.promptPaths, layer.config.prompts),
				context: trusted ? injected.filter((path) => layer.config.context.some((entry) => join(layer.root, entry) === path)) : [],
				rules: rules.filter((rule) => rule.label === `layer ${layer.name}` && rule.root === layer.root).map((rule) => rule.file),
				mcpServers: [...snapshot.servers].filter(([, s]) => s.layer === layer).map(([name]) => name),
			},
		};
	});
	return { cwd: snapshot.cwd, location: snapshot.resolution.location, layers, rules: snapshot.rules.files.map((file) => ({ ...file })), ruleDirs: [...snapshot.ruleDirs], warnings: snapshot.resolution.warnings, trustFile: snapshot.trust.file };
}

/** The `/layers` report. */
export function describe(snapshot: Snapshot, loaded?: readonly ContextFile[]): string {
	const v = view(snapshot, loaded);
	const lines = [`pi-layers for ${v.cwd}`];
	if (v.location.logical) lines.push(`  stands for ${v.location.logical}`);
	if (snapshot.instructions) {
		for (const status of snapshot.instructions.status) lines.push(`  base ${status}`);
		lines.push("  TTSR extensions using ruleDirs, .claude/rules and .pi/rules still read from disk.");
	}
	if (v.layers.length === 0) lines.push("  no layers");
	const showRules = (label: string, root: string, prefix: string) => {
		for (const rule of snapshot.rules.all) {
			if (rule.label !== label || rule.root !== root) continue;
			lines.push(`${prefix}${rule.file} (${rule.kind}; agents: ${rule.agents?.join(", ") ?? "everyone"})`);
			if (rule.agents === null) lines.push(`! ${rule.file}: agents must be a nonempty list of role names${rule.kind === "TTSR" ? "" : "; applies to everyone"}`);
		}
	};
	for (const layer of v.layers) {
		lines.push(`- ${layer.name} at ${layer.root}${layer.viaLogical ? " (via logical location)" : ""}: ${layer.trusted ? "trusted" : "NOT trusted"}`);
		const c = layer.contributes;
		const parts: Array<[string, string[]]> = [["skills", c.skills], ["prompts", c.prompts], ["context", c.context], ["mcp", c.mcpServers]];
		for (const [label, items] of parts) if (items.length) lines.push(`    ${label}: ${items.join(", ")}`);
		showRules(`layer ${layer.name}`, layer.root, "    rules: ");
		if (layer.missing.length) lines.push(`    missing: ${layer.missing.join(", ")}`);
	}
	const app = snapshot.resolution.app;
	if (app) showRules(`repository ${app.name}`, app.root, "- repository rules: ");
	for (const warning of v.warnings) lines.push(`! ${warning.path}: ${warning.message}`);
	if (snapshot.trust.error) lines.push(`! ${snapshot.trust.file}: ${snapshot.trust.error}`);
	lines.push(`trust file: ${v.trustFile}`);
	return lines.join("\n");
}

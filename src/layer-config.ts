import { basename, posix } from "node:path";

// The `.pi/layer.json` format. Every field is optional; paths are relative to the layer root and stay inside it. A file that breaks the format is refused whole, with the reason. An unknown top-level
// field is ignored with a warning, so a file written for a newer version still loads.

export interface LayerConfig {
	name: string;
	skills: string[];
	prompts: string[];
	rules: string[];
	context: string[];
	mcpServers: Record<string, Record<string, unknown>>;
	/** The path fields the file sets itself, as opposed to defaults. */
	declared: PathField[];
}

export type PathField = (typeof PATH_FIELDS)[number];

export const DEFAULT_RULES = [".agents/rules"];
export const DEFAULT_CONTEXT = ["AGENTS.md"];
const PATH_FIELDS = ["skills", "prompts", "rules", "context"] as const satisfies readonly (keyof LayerConfig)[];
const KNOWN = new Set<string>(["name", ...PATH_FIELDS, "mcpServers", "$schema"]);

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function paths(field: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error(`"${field}" has to be a list of relative paths`);
	return value.map((entry: string) => {
		// Checked and returned in a platform-neutral form, so a file means the same on every system: `\` counts as a separator and drive forms count as absolute.
		const portable = posix.normalize(entry.trim().replaceAll("\\", "/"));
		const leaves = portable.startsWith("/") || /^[A-Za-z]:/.test(portable) || portable === ".." || portable.startsWith("../");
		if (leaves) throw new Error(`"${field}" entry "${entry}" leaves the layer root`);
		return portable;
	});
}

/** The parsed config of the layer at `root`, or the reason the text is refused. */
export function parseLayerConfig(text: string, root: string): { config: LayerConfig; warnings: string[] } | { error: string } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (!isRecord(raw)) return { error: "the file has to hold a JSON object" };
	try {
		const unknown = Object.keys(raw).filter((key) => !KNOWN.has(key));
		const warnings = unknown.length ? [`ignored unknown field ${unknown.map((key) => `"${key}"`).join(", ")}`] : [];
		if (raw.name !== undefined && (typeof raw.name !== "string" || !/^[\w.-]{1,64}$/.test(raw.name))) throw new Error('"name" has to be 1 to 64 letters, digits, ".", "_" or "-"');
		const servers = raw.mcpServers ?? {};
		if (!isRecord(servers) || Object.values(servers).some((server) => !isRecord(server))) throw new Error('"mcpServers" has to map server names to objects');
		return {
			config: {
				name: typeof raw.name === "string" ? raw.name : basename(root),
				skills: raw.skills === undefined ? [] : paths("skills", raw.skills),
				prompts: raw.prompts === undefined ? [] : paths("prompts", raw.prompts),
				rules: raw.rules === undefined ? DEFAULT_RULES : paths("rules", raw.rules),
				context: raw.context === undefined ? DEFAULT_CONTEXT : paths("context", raw.context),
				mcpServers: servers as Record<string, Record<string, unknown>>,
				declared: PATH_FIELDS.filter((field) => raw[field] !== undefined),
			},
			warnings,
		};
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

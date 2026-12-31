import { dirname, join } from "node:path";
import { cost, type Desk, type Doc, type Level, skillCost } from "./desk.ts";
import { realDisk } from "./disk.ts";
import { replaceFile } from "./replace.ts";

// How much text a level may load into every session: the larger of 2 KB and its size when the tool first saw it. The user can set another figure under `budget` in pi-layers.json.

const FLOOR = 2048;
const fileOf = (desk: Desk) => join(dirname(desk.options.trustFile), "pi-layers-sizes.json");

function seen(desk: Desk): Record<string, number> {
	try {
		const raw: unknown = JSON.parse(realDisk.read(fileOf(desk)) ?? "{}");
		return raw !== null && typeof raw === "object" ? raw as Record<string, number> : {};
	} catch {
		return {};
	}
}

/** The size of a level now, or as an edit leaves it. */
export function sizeOf(level: Level, after?: ReadonlyMap<Doc, string | undefined>, added: { doc: Doc; skill?: boolean }[] = []): number {
	const text = (doc: Doc) => (after?.has(doc) ? after.get(doc) : doc.text);
	const own = level.loads.reduce((sum, { doc }) => sum + cost(doc.file, text(doc) ?? ""), 0);
	return level.skillBytes + own + added.filter(({ doc }) => !level.loads.some((load) => load.doc === doc)).reduce((sum, { doc, skill }) => sum + (skill ? skillCost(text(doc) ?? "") : cost(doc.file, text(doc) ?? "")), 0);
}

export function budgetOf(desk: Desk, level: Level): number {
	return desk.trust.budget?.get(level.logical) ?? Math.max(FLOOR, seen(desk)[level.logical] ?? sizeOf(level));
}

/** Remembers the size of levels seen for the first time. */
export async function noteSizes(desk: Desk, levels: Level[]): Promise<void> {
	if (levels.every((level) => level.logical in seen(desk))) return;
	await replaceFile(fileOf(desk), () => {
		const known = seen(desk);
		for (const level of levels) known[level.logical] ??= sizeOf(level);
		return `${JSON.stringify(known, null, "\t")}\n`;
	});
}

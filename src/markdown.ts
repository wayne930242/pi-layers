// Rule files: YAML-ish frontmatter with `paths:` (a glob, an inline list, or a block list), and whole-line HTML comments dropped from the body outside fenced code.
// Ported from pi-code `extensions/claude-rules.ts` and `extensions/internal/strip-comments.ts` (MIT, ilovepixelart, v1.10.2).

export interface Frontmatter {
	paths: string[];
	body: string;
}

const unquote = (value: string): string => value.replace(/^["']|["']$/g, "");

/** Split a flow sequence on its top-level commas: a comma inside `{ts,tsx}` or quotes belongs to its entry. */
function splitInline(value: string): string[] {
	const entries: string[] = [];
	let current = "";
	let depth = 0;
	let quote: string | undefined;
	for (const ch of value.replace(/^\[/, "").replace(/\]$/, "")) {
		if (quote !== undefined) {
			if (ch === quote) quote = undefined;
			current += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (ch === "," && depth === 0) {
			entries.push(current);
			current = "";
		} else {
			depth = ch === "{" ? depth + 1 : ch === "}" ? Math.max(0, depth - 1) : depth;
			current += ch;
		}
	}
	entries.push(current);
	return entries.map((entry) => unquote(entry.trim())).filter(Boolean);
}

function parsePaths(frontmatter: string): string[] {
	const lines = frontmatter.split("\n");
	const index = lines.findIndex((line) => /^\s*paths\s*:/.test(line));
	if (index === -1) return [];
	let inline = (lines[index] ?? "").replace(/^\s*paths\s*:/, "").trim();
	if (inline) {
		// A flow sequence that closes on a later line is joined back; an unterminated one runs to the end of the frontmatter.
		if (inline.startsWith("[") && !inline.includes("]")) {
			for (let i = index + 1; i < lines.length; i++) {
				inline += ` ${(lines[i] ?? "").trim()}`;
				if ((lines[i] ?? "").includes("]")) break;
			}
		}
		return splitInline(inline);
	}
	const items: string[] = [];
	for (let i = index + 1; i < lines.length; i++) {
		const entry = (lines[i] ?? "").trimStart();
		if (!entry.startsWith("-")) break;
		const value = entry.slice(1).trim();
		if (!value) break;
		items.push(unquote(value));
	}
	return items;
}

/** Split frontmatter off the front of a rule file, extracting `paths`. */
export function parseFrontmatter(content: string): Frontmatter {
	const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
	if (!match) return { paths: [], body: content };
	return { paths: parsePaths(match[1] ?? ""), body: content.slice(match[0].length) };
}

interface Fence {
	marker: string;
	length: number;
}

const fenceMarker = (line: string): string | undefined => (line.startsWith("```") ? "`" : line.startsWith("~~~") ? "~" : undefined);

function fenceLength(line: string, marker: string): number {
	let length = 0;
	while (length < line.length && line[length] === marker) length++;
	return length;
}

/** Remove whole-line HTML comments, keeping fenced code and comments that share a line with content. */
export function stripBlockComments(text: string): string {
	const out: string[] = [];
	let fence: Fence | undefined;
	let inComment = false;
	for (const line of text.split("\n")) {
		if (inComment) {
			const close = line.indexOf("-->");
			if (close === -1) continue;
			const rest = line.slice(close + 3);
			if (rest.trim()) out.push(rest.trimStart());
			inComment = false;
			continue;
		}
		const trimmed = line.trimStart();
		const marker = fenceMarker(trimmed);
		if (marker !== undefined && fence === undefined) {
			fence = { marker, length: fenceLength(trimmed, marker) };
			out.push(line);
			continue;
		}
		if (fence !== undefined) {
			if (marker === fence.marker && fenceLength(trimmed, marker) >= fence.length) fence = undefined;
			out.push(line);
			continue;
		}
		let rest = trimmed;
		let sawComment = false;
		while (rest.startsWith("<!--")) {
			sawComment = true;
			const close = rest.indexOf("-->");
			if (close === -1) {
				inComment = true;
				rest = "";
				break;
			}
			rest = rest.slice(close + 3).trimStart();
		}
		if (sawComment && !rest) continue;
		out.push(line);
	}
	return out.join("\n");
}

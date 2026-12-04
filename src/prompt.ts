import type { ContextFile } from "./context.ts";

// Adds layer context and rules to the options pi builds a run's system prompt from: files as context files (one per file, titled), pointers as appended instructions. A provider that rebuilds
// the prompt from the options keeps them. Follows pi-code `extensions/claude-rules.ts` (MIT, ilovepixelart, v1.10.2).

interface PromptOptions {
	contextFiles?: ContextFile[];
	appendSystemPrompt?: string;
	forceSystemPrompt?: string;
}

export interface PromptEvent {
	systemPrompt: string;
	systemPromptOptions?: PromptOptions;
}

export interface Additions {
	files: ContextFile[];
	pointers: string;
}

const asText = (additions: Additions): string =>
	[...additions.files.map((file) => `<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>`), additions.pointers].filter(Boolean).map((part) => `\n\n${part}`).join("");

/** Applies `additions` to the run; returns a replacement prompt only where the options do not reach the rendered prompt. */
export function applyToPrompt(event: PromptEvent, additions: Additions): { systemPrompt: string } | undefined {
	if (additions.files.length === 0 && !additions.pointers) return undefined;
	const options = event.systemPromptOptions;
	const before = event.systemPrompt;
	const contextFiles = options?.contextFiles;
	if (options && contextFiles) {
		const append = options.appendSystemPrompt;
		contextFiles.push(...additions.files.map((file) => ({ ...file })));
		if (additions.pointers) options.appendSystemPrompt = append ? `${append}\n\n${additions.pointers}` : additions.pointers;
		// pi re-renders the prompt from the options: done.
		if (event.systemPrompt !== before) return undefined;
		// A prompt an earlier handler forced stays as it is, and the options still serve a rebuilding provider. Otherwise an older pi reuses the options next turn, so the edit is undone.
		if (options.forceSystemPrompt === undefined) {
			contextFiles.splice(contextFiles.length - additions.files.length, additions.files.length);
			options.appendSystemPrompt = append;
		}
	}
	return { systemPrompt: before + asText(additions) };
}

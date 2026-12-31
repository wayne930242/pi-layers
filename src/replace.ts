import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { physical, realDisk } from "./disk.ts";

const STALE_MS = 60_000, WAIT_MS = 5_000;

/** Replaces a file by a rename, under a lock next to it. `next` sees the text under the lock and may throw to leave it alone; undefined removes it. */
export async function replaceFile(path: string, next: (text: string | undefined) => string | undefined): Promise<void> {
	const file = physical(path), lock = `${file}.lock`, deadline = Date.now() + WAIT_MS;
	await mkdir(dirname(file), { recursive: true });
	for (;;) {
		try {
			await (await open(lock, "wx")).close();
			break;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST") throw error;
			const age = await stat(lock).then(({ mtimeMs }) => Date.now() - mtimeMs, () => 0);
			// Its holder writes one small file; after a minute it is gone.
			if (age > STALE_MS) await rm(lock, { force: true });
			else if (Date.now() > deadline) throw new Error(`${lock} is held by another edit`);
			else await delay(50);
		}
	}
	const draft = `${file}.${randomUUID()}.tmp`;
	try {
		const mode = await stat(file).then(({ mode }) => mode & 0o7777, () => undefined);
		const text = next(realDisk.read(file));
		if (text === undefined) return void await rm(file, { force: true });
		await writeFile(draft, text);
		if (mode !== undefined) await chmod(draft, mode);
		await rename(draft, file);
	} finally {
		await rm(draft, { force: true });
		await rm(lock, { force: true });
	}
}

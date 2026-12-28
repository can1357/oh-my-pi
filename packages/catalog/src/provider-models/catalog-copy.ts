/**
 * The models catalog response kept between sessions, so a session's first
 * catalog request revalidates it (`If-None-Match`) instead of downloading the
 * catalog again. One file holds the ETag line and the raw body, replaced
 * atomically, so the two always match.
 */
import * as fs from "node:fs/promises";
import { getModelCatalogCachePath, isEnoent, isTestOnRealAgentDir, renameWithRetries } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";

/** A kept catalog response: its validator and its body as served (zstd or JSON). */
export interface CatalogCopy {
	etag: string;
	body: Uint8Array;
}

/**
 * Reads the kept copy; undefined when there is none or it is unreadable. A test
 * still on the developer's own agent dir never reads or writes theirs.
 */
export async function readCatalogCopy(): Promise<CatalogCopy | undefined> {
	if (isTestOnRealAgentDir()) return undefined;
	const target = getModelCatalogCachePath();
	let data: Uint8Array;
	try {
		data = await fs.readFile(target);
	} catch (error) {
		if (!isEnoent(error)) logger.debug("models catalog copy unreadable", { error: String(error) });
		return undefined;
	}
	const newline = data.indexOf(0x0a);
	if (newline <= 0) return undefined;
	return { etag: new TextDecoder().decode(data.subarray(0, newline)), body: data.subarray(newline + 1) };
}

/** Replaces the kept copy. A failure only costs the next session a full download. */
export async function writeCatalogCopy(copy: CatalogCopy): Promise<void> {
	if (isTestOnRealAgentDir()) return;
	const target = getModelCatalogCachePath();
	const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
	try {
		await Bun.write(temp, [`${copy.etag}\n`, copy.body]);
		await renameWithRetries(temp, target);
	} catch (error) {
		logger.debug("models catalog copy not written", { error: String(error) });
		await fs.rm(temp, { force: true });
	}
}

import { logger, parseSpillUrl, spillUrl } from "@oh-my-pi/pi-utils";
import type { SessionManager } from "../session/session-manager";
import type { SpotlightDetails } from "../tools/details/spotlight";
import type { ShapedTool, ShapeSink } from "./types";

/**
 * Text of a session spill, by id or as its `local://N.log` URL (a tool's full output, a shaped result's original),
 * or null when it is gone or unreadable.
 */
export async function readArtifactText(
	sessionManager: Pick<SessionManager, "getArtifactPath">,
	ref: string,
): Promise<string | null> {
	const id = String(parseSpillUrl(ref) ?? ref);
	const artifactPath = await sessionManager.getArtifactPath(id);
	if (!artifactPath) return null;
	try {
		return await Bun.file(artifactPath).text();
	} catch (error) {
		logger.debug("spotlight: artifact unreadable", { id, error: String(error) });
		return null;
	}
}

/** Whether `text`, read from a spill, was `chars` long when saved: reading drops a leading byte order mark. */
export function hasSavedSize(text: string, chars: number): boolean {
	return text.length === chars || text.length + 1 === chars;
}

/**
 * Whether `text`, read from the spill `spotlight` names, has its original's size. A session branched without its
 * spills by an older version may hold another result's text under that name.
 */
export function isOriginalText(spotlight: SpotlightDetails, text: string): boolean {
	let lines = 1;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) lines++;
	if (lines !== spotlight.original?.lines) return false;
	// A read's `inChars` counts its page, not the file lines its original holds.
	return spotlight.tool === "read" || hasSavedSize(text, spotlight.inChars);
}

/** Whether both sides of a shaped result's comparison can still be read: its original and, held back, its would-be text. */
export async function spotlightAvailable(
	sessionManager: Pick<SessionManager, "getArtifactPath">,
	spotlight: SpotlightDetails,
): Promise<boolean> {
	const { original } = spotlight;
	if (!original) return false;
	const refs = spotlight.holdout || spotlight.gated ? [original.url, original.shapedUrl] : [original.url];
	for (const ref of refs) {
		if (ref === undefined || !(await sessionManager.getArtifactPath(String(parseSpillUrl(ref) ?? ref)))) return false;
	}
	return true;
}

/**
 * Saves the text a shaped result hides as a session spill, read back with `read local://N.log` (and line
 * selectors, `local://N.log:A-B`). Sessions without a file spill under the temporary `local://` root.
 */
export class ArtifactShapeSink implements ShapeSink {
	readonly #sessionManager: Pick<SessionManager, "saveArtifact">;

	constructor(sessionManager: Pick<SessionManager, "saveArtifact">) {
		this.#sessionManager = sessionManager;
	}

	/** @throws {Error} when the session no longer stores artifacts (released); shaping then keeps the result whole. */
	async save(text: string, label: ShapedTool): Promise<string> {
		const id = await this.#sessionManager.saveArtifact(text);
		if (id === undefined) throw new Error(`spotlight: session stores no spills (${label})`);
		return spillUrl(id);
	}
}

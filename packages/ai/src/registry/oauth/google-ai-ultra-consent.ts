/**
 * Machine-local "force re-consent" request for the Google AI Ultra sign-in.
 *
 * Google asks that `prompt=consent` (and `login_hint`) be sent only when a
 * grant must be re-consented: the sign-in came back without the plan scope or
 * a refresh token, or Gemini refused a token for missing scopes. The request
 * lives in `<agentDir>/google-ai-ultra-reconsent.json`, so it survives restarts
 * without ever syncing, and the next user-initiated sign-in consumes it.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";

const REQUEST_FILENAME = "google-ai-ultra-reconsent.json";

/** A pending re-consent request; `email` becomes the authorize URL's `login_hint`. */
export interface GoogleAiUltraReconsent {
	email?: string;
}

/** Ask the next `/login google-ai-ultra` to force Google's consent screen. Never throws. */
export async function requestGoogleAiUltraReconsent(email?: string): Promise<void> {
	try {
		const value: GoogleAiUltraReconsent = email ? { email } : {};
		await Bun.write(path.join(getAgentDir(), REQUEST_FILENAME), JSON.stringify(value));
	} catch (error) {
		logger.warn("Could not record the Google AI Ultra re-consent request", { error });
	}
}

/** The pending re-consent request, if any; a damaged one still forces consent. */
export async function readGoogleAiUltraReconsent(): Promise<GoogleAiUltraReconsent | undefined> {
	let value: string;
	try {
		value = await Bun.file(path.join(getAgentDir(), REQUEST_FILENAME)).text();
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Could not read the Google AI Ultra re-consent request", { error });
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(value);
		const email = isRecord(parsed) && typeof parsed.email === "string" && parsed.email ? parsed.email : undefined;
		return { email };
	} catch {
		return {};
	}
}

/** Drop the request after a sign-in that granted everything. */
export async function clearGoogleAiUltraReconsent(): Promise<void> {
	await fs.rm(path.join(getAgentDir(), REQUEST_FILENAME), { force: true });
}

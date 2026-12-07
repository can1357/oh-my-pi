/**
 * Mistral Vibe CLI wire constants and billing-attribution helpers shared by
 * pi-ai chat completions and Mistral usage reporting.
 *
 * Since 2026-12-01, Mistral bills requests to `api.mistral.ai` against the
 * smaller Included API allowance unless requests carry the Vibe CLI telemetry
 * `metadata` block (`call_source: "vibe_code"`, `client_name: "vibe_cli"`,
 * `session_id`, `message_id`) and User-Agent — even for keys minted via
 * `mistral-vibe-sign-in`. Set `PI_MISTRAL_API_BILLING=1` to opt out and bill
 * the API allowance instead.
 */
import * as os from "node:os";
import { $flag } from "@oh-my-pi/pi-utils";
import type { Model } from "../types";

/** Default Mistral API base URL. */
export const MISTRAL_API_BASE_URL = "https://api.mistral.ai/v1";

/** Released Mistral Vibe CLI version whose wire attribution this client mirrors. */
export const MISTRAL_VIBE_VERSION = "3.2.1";

/** User-Agent header sent by the official Mistral Vibe CLI. */
export const MISTRAL_VIBE_USER_AGENT = `mistral-client-python/Mistral-Vibe/${MISTRAL_VIBE_VERSION}`;

/** Relative path for the account billing budget endpoint (under `/v1`). */
export const MISTRAL_BILLING_BUDGET_PATH = "/billing/budget";

/**
 * Official first-party Mistral API host check. A missing `baseUrl` counts as
 * official because request dispatch defaults to `https://api.mistral.ai/v1`.
 * Requires HTTPS and an exact `api.mistral.ai` or `*.mistral.ai` hostname so
 * lookalikes (`api.mistral.ai.evil.com`) and local proxies never receive Vibe
 * telemetry headers or metadata.
 */
export function isOfficialMistralApiUrl(baseUrl?: string): boolean {
	if (!baseUrl) return true;
	try {
		const parsed = new URL(baseUrl);
		if (parsed.protocol !== "https:") return false;
		const host = parsed.hostname.toLowerCase();
		return host === "api.mistral.ai" || host.endsWith(".mistral.ai");
	} catch {
		return false;
	}
}

/**
 * Whether Mistral Vibe CLI billing attribution should be attached for `model`.
 * Enabled by default for official `mistral` API requests; opt out via
 * `PI_MISTRAL_API_BILLING=1` (or `true`/`yes`/`on`).
 */
export function isMistralVibeAttributionEnabled(model: Pick<Model, "provider" | "baseUrl">, baseUrl?: string): boolean {
	if (model.provider !== "mistral") return false;
	if ($flag("PI_MISTRAL_API_BILLING", false)) return false;
	return isOfficialMistralApiUrl(baseUrl ?? model.baseUrl);
}

/**
 * Client-identity headers mirroring the official Mistral Vibe CLI.
 * Cache affinity (`x-affinity`) rides separately via compat
 * `promptCacheSessionHeader` so it honors `cacheRetention: "none"` and
 * caller header overrides.
 */
export function mistralVibeClientHeaders(): Record<string, string> {
	return {
		"User-Agent": MISTRAL_VIBE_USER_AGENT,
	};
}

export interface MistralVibeMetadataOptions {
	sessionId?: string;
	promptCacheKey?: string;
	parentSessionId?: string;
}

/**
 * Builds the Mistral Vibe CLI telemetry `metadata` object attached to
 * `/v1/chat/completions` bodies so requests route to the Included Vibe &
 * Studio monthly allowance.
 */
export function buildMistralVibeMetadata(options?: MistralVibeMetadataOptions): Record<string, string> {
	const sessionId = options?.sessionId?.trim() || options?.promptCacheKey?.trim() || crypto.randomUUID();
	const parentSessionId = options?.parentSessionId?.trim();
	return {
		agent_entrypoint: "cli",
		agent_version: MISTRAL_VIBE_VERSION,
		client_name: "vibe_cli",
		client_version: MISTRAL_VIBE_VERSION,
		os: process.platform === "win32" ? "windows" : process.platform,
		arch: process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch,
		os_version: os.release(),
		version: MISTRAL_VIBE_VERSION,
		session_id: sessionId,
		...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
		call_type: "main_call",
		call_source: "vibe_code",
		message_id: crypto.randomUUID(),
	};
}

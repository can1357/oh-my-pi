/**
 * omp pass banked resets on Stencil Cloud.
 *
 *   GET  /v1/usage                    → the `resets` block lists the banked credits
 *   POST /v1/usage/resets/consume     → `{ creditId, redeemRequestId }` spends one
 *
 * A spent credit zeroes the plan's 5-hour and weekly windows at once. `redeemRequestId` is the
 * idempotency key: retrying with the same id after a lost response or a `503` never double-spends.
 * The consume answer carries a Codex-compatible `code` (`reset`, `already_redeemed`, `no_credit`,
 * `nothing_to_reset`, `plan_inactive`); refusals outside 2xx carry `{ error: { code } }`
 * (`reset_requires_login`, `billing_unavailable`, `invalid_request`).
 */
import { normalizeStencilCloudOrigin, STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER } from "@oh-my-pi/pi-wire";
import type { FetchImpl } from "../types";
import type { UsageReport, UsageResetCredit, UsageResetCredits } from "../usage";
import { isRecord } from "../utils";
import { parseStencilResetCredits, parseStencilUsageBody } from "./stencil";

interface StencilResetAuth {
	accessToken: string;
	accountId?: string;
	email?: string;
	/** Model-row base URL or Cloud origin override; defaults to `STENCIL_CLOUD_URL`/production. */
	baseUrl?: string;
	fetch: FetchImpl;
	signal?: AbortSignal;
	onRateLimited?: (delayMs: number | undefined) => void;
}

/** Banked resets of one account, with the usage report the same response carried. */
export interface StencilResetCreditList extends UsageResetCredits {
	credits: UsageResetCredit[];
	report?: UsageReport;
}

export interface StencilResetConsumeResult {
	/** `true` only when `code === "reset"`. */
	ok: boolean;
	code: string;
	/** HTTP status of the consume call (`0` when the request never got an answer). */
	status: number;
	/** Normalized limit ids Cloud cleared (`stencil:5h`, `stencil:7d`). */
	cleared?: string[];
	/** Server-requested wait (`Retry-After`) before retrying with the same request id. */
	retryAfterMs?: number;
}

function headers(auth: StencilResetAuth): Record<string, string> {
	return {
		Accept: "application/json",
		Authorization: `Bearer ${auth.accessToken}`,
		[STENCIL_CLIENT_HEADER]: CLIENT_IDENTITY,
	};
}

function retryAfterMs(response: Response): number | undefined {
	const raw = response.headers.get("retry-after");
	if (!raw) return undefined;
	const seconds = Number(raw);
	return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

/** List the account's banked resets; `null` on transport, auth or HTTP failure. */
export async function listStencilResetCredits(auth: StencilResetAuth): Promise<StencilResetCreditList | null> {
	const endpoint = `${normalizeStencilCloudOrigin(auth.baseUrl)}/v1/usage`;
	let payload: unknown;
	let etag: string | null;
	try {
		const response = await auth.fetch(endpoint, {
			headers: headers(auth),
			signal: auth.signal,
		});
		if (!response.ok) {
			if (response.status === 429) auth.onRateLimited?.(retryAfterMs(response));
			return null;
		}
		etag = response.headers.get("etag");
		payload = await response.json();
	} catch {
		auth.signal?.throwIfAborted();
		return null;
	}
	const report = parseStencilUsageBody(payload, endpoint, etag, Date.now(), auth) ?? undefined;
	const resets = parseStencilResetCredits(payload) ?? {
		availableCount: 0,
		redeemableCount: 0,
		credits: [],
	};
	return { ...resets, ...(report && { report }) };
}

/**
 * Spend banked reset `creditId` under idempotency key `redeemRequestId` (8–64 of `[A-Za-z0-9_-]`).
 * Transport failures answer `network_error` with status `0`: the caller keeps the request id and retries.
 */
export async function consumeStencilResetCredit(
	auth: StencilResetAuth & { creditId: string; redeemRequestId: string },
): Promise<StencilResetConsumeResult> {
	let response: Response;
	try {
		response = await auth.fetch(`${normalizeStencilCloudOrigin(auth.baseUrl)}/v1/usage/resets/consume`, {
			method: "POST",
			headers: { ...headers(auth), "Content-Type": "application/json" },
			body: JSON.stringify({
				creditId: auth.creditId,
				redeemRequestId: auth.redeemRequestId,
			}),
			signal: auth.signal,
		});
	} catch {
		auth.signal?.throwIfAborted();
		return { ok: false, code: "network_error", status: 0 };
	}
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}
	const retryAfter = retryAfterMs(response);
	const status = response.status;
	if (!response.ok) {
		const errorCode = isRecord(body) && isRecord(body.error) ? body.error.code : undefined;
		return {
			ok: false,
			code: typeof errorCode === "string" && errorCode ? errorCode : `http_${status}`,
			status,
			...(retryAfter !== undefined && { retryAfterMs: retryAfter }),
		};
	}
	if (!isRecord(body) || typeof body.code !== "string") return { ok: false, code: "malformed_response", status };
	if (body.code !== "reset") return { ok: false, code: body.code, status };
	const cleared = (Array.isArray(body.cleared) ? body.cleared : ["5h", "7d"])
		.filter((id): id is string => id === "5h" || id === "7d")
		.map(id => `${STENCIL_PROVIDER}:${id}`);
	return { ok: true, code: "reset", status, cleared };
}

/**
 * Client half of the auth gateway's `GET /v1/usage`, for a machine whose
 * providers ride the gateway (`transport: pi-native`).
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { UsageResponse } from "../auth-broker/types";
import { usageResponseSchema } from "../auth-broker/wire-schemas";
import { AuthGatewayError } from "../error";

/** The gateway resolves every account's usage per request; allow for a cold multi-account fan-out. */
export const AUTH_GATEWAY_USAGE_TIMEOUT_MS = 60_000;

export interface FetchAuthGatewayUsageOptions {
	/** Gateway root, as a pi-native provider's `baseUrl`; trailing slashes are trimmed. */
	baseUrl: string;
	/** Bearer sent as `Authorization: Bearer <token>`; omitted for a `--no-auth` gateway. */
	token?: string;
	signal?: AbortSignal;
	/** Default {@link AUTH_GATEWAY_USAGE_TIMEOUT_MS}. */
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
}

/** `GET {baseUrl}/v1/usage`. Throws `AuthGatewayError` (with `status`) on a non-2xx answer, `Error` on a malformed body. */
export async function fetchAuthGatewayUsage(options: FetchAuthGatewayUsageOptions): Promise<UsageResponse> {
	const url = `${options.baseUrl.replace(/\/+$/, "")}/v1/usage`;
	const timeout = AbortSignal.timeout(options.timeoutMs ?? AUTH_GATEWAY_USAGE_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (options.token) headers.Authorization = `Bearer ${options.token}`;
	const response = await (options.fetchImpl ?? fetch)(url, { headers, signal });
	const text = await response.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	if (!response.ok) {
		const detail =
			isRecord(body) && typeof body.error === "string" ? body.error : text.slice(0, 200) || response.statusText;
		throw new AuthGatewayError(`auth-gateway ${response.status}: ${detail}`, response.status, response.headers);
	}
	const validated = usageResponseSchema(body);
	if (validated instanceof type.errors) {
		throw new Error(`auth-gateway /v1/usage returned an unexpected body: ${validated.summary}`);
	}
	return validated as UsageResponse;
}

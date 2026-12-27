import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import {
	appendRawHttpRequestDumpForRefusal,
	buildHttp400DumpPayload,
	buildRefusalDumpPayload,
	type CapturedHttpErrorResponse,
	finalizeErrorMessage,
	pruneHttpRequestDumps,
	type RawHttpRequestDump,
	rewriteClinePassError,
	shouldDumpRejectedRequest,
} from "@oh-my-pi/pi-ai/utils/http-inspector";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { assistant } from "./helpers/uai5";

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const MUSE_DENIAL_BODY =
	"This API key is billed to a Muse Code subscription. Muse Code subscriptions cover requests from the Muse Code client only. Use it in Muse Code, or use a pay-as-you-go API key for other clients.";
const MUSE_DENIAL_SUFFIX = " (type=permission_error param=client_attestation_denied)";
const MUSE_DENIAL_PAYLOAD = {
	error: {
		message: MUSE_DENIAL_BODY,
		type: "permission_error",
		param: "client_attestation_denied",
	},
};
const MUSE_DENIAL_RESPONSE: CapturedHttpErrorResponse = {
	status: 403,
	bodyText: JSON.stringify(MUSE_DENIAL_PAYLOAD),
	bodyJson: MUSE_DENIAL_PAYLOAD,
};

const dump: RawHttpRequestDump = {
	provider: "anthropic",
	api: "anthropic-messages",
	model: "claude-opus-4-8",
	method: "POST",
	url: "https://api.anthropic.com/v1/messages",
	headers: { "x-api-key": "secret-key", "content-type": "application/json" },
	body: { messages: [{ role: "user", content: "hi" }] },
};

describe("HTTP request dumps", () => {
	it("keeps the request top-level and records the rejection status and message", () => {
		const message = "400 image exceeds 5 MB limit";
		const payload = buildHttp400DumpPayload(dump, new HttpError(400, message), message);
		expect(payload).toMatchObject({
			provider: dump.provider,
			url: dump.url,
			body: dump.body,
			errorResponse: { status: 400, message },
		});
	});

	it("records the same message-derived status that enables dumping", () => {
		const message = "400 Bad Request: image exceeds 5 MB limit";
		const error = new Error(message);
		expect(shouldDumpRejectedRequest(error)).toBe(true);
		expect(buildHttp400DumpPayload(dump, error, message).errorResponse).toEqual({ status: 400, message });
	});

	it.each(["x-api-key", "x-goog-api-key", "x-amz-security-token"])(
		"redacts %s and URL queries but retains content type",
		header => {
			const endpoint = "https://gateway.example.com/bedrock/model/anthropic.claude-opus-4-8/converse-stream";
			const payload = buildHttp400DumpPayload(
				{
					...dump,
					url: `${endpoint}?code=secret-token`,
					headers: { [header]: "secret", "content-type": "application/json" },
				},
				new HttpError(400, "rejected"),
				"rejected",
			);
			expect(payload.url).toBe(`${endpoint}[redacted-query]`);
			expect(payload.headers?.[header]).toBe("[redacted]");
			expect(payload.headers?.["content-type"]).toBe("application/json");
		},
	);

	it.each([
		[400, true],
		[413, true],
		[401, false],
		[403, false],
		[404, false],
		[429, false],
		[500, false],
		[502, false],
		[503, false],
		[504, false],
	] as const)("sets dump eligibility for HTTP %d to %j", (status, eligible) => {
		expect(shouldDumpRejectedRequest(new HttpError(status, "failed"))).toBe(eligible);
	});

	it("skips errors without an HTTP status", () => {
		expect(shouldDumpRejectedRequest(new Error("network reset"))).toBe(false);
	});

	it("redacts fallback_credit_token in rejected request dumps and returned error diagnostics without mutating the request", async () => {
		const token = "test-credit-token";
		const requestBody = {
			model: "claude-opus-4-8",
			fallback_credit_token: token,
			messages: [{ role: "user", content: "hi" }],
		};
		const creditDump: RawHttpRequestDump = { ...dump, body: requestBody };
		const quotedMessage = `400 invalid fallback_credit_token "${token}"`;
		const error = new HttpError(400, quotedMessage);

		const payload = buildHttp400DumpPayload(creditDump, error, quotedMessage);
		expect(payload.body).toEqual({ ...requestBody, fallback_credit_token: "[redacted]" });
		expect(payload.errorResponse).toEqual({
			status: 400,
			message: '400 invalid fallback_credit_token "[redacted]"',
		});
		expect(requestBody.fallback_credit_token).toBe(token);

		expect(await finalizeErrorMessage(error, creditDump)).toBe('400 invalid fallback_credit_token "[redacted]"');
		expect(await finalizeErrorMessage(new HttpError(500, `500 upstream quoted ${token}`), creditDump)).toBe(
			"500 upstream quoted [redacted]",
		);
	});

	it("redacts issued and redeemed fallback_credit_token throughout refusal dumps while preserving the live reply", async () => {
		const token = "test-issued-token";
		const redeemedToken = "test-redeemed-token";
		const reply: AssistantMessage = assistant(
			[
				{ type: "text", text: `Partial reply quoted ${redeemedToken}` },
				{ type: "thinking", thinking: `Reasoning quoted ${token}` },
			],
			{
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-fable-5",
				requestId: "req_refusal_1",
				stopReason: "error",
				stopDetails: {
					type: "refusal",
					category: "cyber",
					explanation: `Refused with credit ${token}`,
					fallback_credit_token: token,
					fallback_has_prefill_claim: true,
				},
				fallbackCreditRedactionTokens: [redeemedToken],
				fallbackCreditHandle: {
					token,
					prefillClaim: true,
					params: {
						model: "claude-fable-5",
						messages: [{ role: "user", content: "hi" }],
						max_tokens: 1024,
						stream: true,
					},
					expiresAt: Date.now() + 60_000,
				},
			},
		);
		const message = `Refusal (cyber): Refused with credit ${token}`;

		const payload = buildRefusalDumpPayload(dump, message, reply);
		expect(payload.errorResponse.message).toBe("Refusal (cyber): Refused with credit [redacted]");
		expect(payload.reply.stopDetails).toEqual({
			type: "refusal",
			category: "cyber",
			explanation: "Refused with credit [redacted]",
			fallback_credit_token: "[redacted]",
			fallback_has_prefill_claim: true,
		});
		expect(payload.reply.content).toEqual([
			{ type: "text", text: "Partial reply quoted [redacted]" },
			{ type: "thinking", thinking: "Reasoning quoted [redacted]" },
		]);
		expect(JSON.stringify(payload)).not.toContain(token);
		expect(JSON.stringify(payload)).not.toContain(redeemedToken);
		expect(await appendRawHttpRequestDumpForRefusal(message, dump, reply)).toBe(
			"Refusal (cyber): Refused with credit [redacted]",
		);
		expect(reply.stopDetails?.fallback_credit_token).toBe(token);
		expect(reply.fallbackCreditHandle?.token).toBe(token);
		expect(reply.content).toEqual([
			{ type: "text", text: `Partial reply quoted ${redeemedToken}` },
			{ type: "thinking", thinking: `Reasoning quoted ${token}` },
		]);
	});
});

describe("rewriteClinePassError", () => {
	it.each<[string, ...string[]]>([
		["the user is not subscribed to required model plan", "requires a ClinePass subscription", "free"],
		["No access to ClinePass subscription models yet. Subscribe to ClinePass", "requires a ClinePass subscription"],
		[
			"organization accounts cannot use individual model inference subscriptions",
			"organization accounts",
			"personal Cline API key",
		],
		["model not found", "removed this model from the roster", "/model"],
		[
			"Error 403: deepseek/deepseek-v4-flash is only available via Cline product surfaces. If you are using an old version of Cline, please update to the latest version",
			"official product surfaces",
			"/model",
		],
	])("adds actionable guidance for %j", (message, ...parts) => {
		const rewritten = rewriteClinePassError(message, "cline-pass");
		for (const part of parts) expect(rewritten).toContain(part);
	});

	it.each([
		["model not found", "openrouter"],
		["500 internal server error", "cline-pass"],
	] as const)("leaves %j untouched on %s", (message, provider) => {
		expect(rewriteClinePassError(message, provider)).toBe(message);
	});
});

describe("finalizeErrorMessage", () => {
	it.each([
		["without error metadata", MUSE_DENIAL_BODY],
		["with metadata already present", `${MUSE_DENIAL_BODY}${MUSE_DENIAL_SUFFIX}`],
		["with the provider text truncated", MUSE_DENIAL_BODY.slice(0, 60)],
	])("prints the complete body and suffix once when thrown %s", async (_name, body) => {
		const message = await finalizeErrorMessage(new Error(`403 ${body}`), undefined, MUSE_DENIAL_RESPONSE);
		expect(message).toBe(`403 ${MUSE_DENIAL_BODY}${MUSE_DENIAL_SUFFIX}`);
	});

	it("prints a truncated body once when a retry header is present, with the hint last", async () => {
		const core = "slow down ".repeat(500);
		const payload = { error: { message: core, type: "rate_limit" } };
		const captured: CapturedHttpErrorResponse = {
			status: 429,
			bodyText: JSON.stringify(payload),
			bodyJson: payload,
			headers: new Headers({ "retry-after-ms": "1000" }),
		};
		const message = await finalizeErrorMessage(new Error(`429 ${core.slice(0, 4096)}`), undefined, captured);

		expect(message).toBe(`429 ${core} (type=rate_limit) retry-after-ms=1000`);
	});

	it("keeps the retry hint when a bodyless status line is replaced by the captured payload", async () => {
		const headers = new Headers({ "retry-after-ms": "250" });
		const captured: CapturedHttpErrorResponse = { ...MUSE_DENIAL_RESPONSE, headers };
		const message = await finalizeErrorMessage(new Error("403 status code (no body)"), undefined, captured);

		expect(message).toBe(`403 status code: ${MUSE_DENIAL_BODY}${MUSE_DENIAL_SUFFIX} retry-after-ms=250`);
	});

	it("restores a truncated body that starts like the status code without touching the status code", async () => {
		const core = "403 forbidden by upstream policy";
		const payload = { error: { message: core, type: "permission_error" } };
		const captured: CapturedHttpErrorResponse = { status: 403, bodyText: JSON.stringify(payload), bodyJson: payload };
		const message = await finalizeErrorMessage(new Error("403 403"), undefined, captured);

		expect(message).toBe(`403 ${core} (type=permission_error)`);
	});

	it("joins a provider body the thrown message does not carry", async () => {
		const payload = { message: "upstream exploded" };
		const captured: CapturedHttpErrorResponse = { status: 500, bodyText: JSON.stringify(payload), bodyJson: payload };
		const message = await finalizeErrorMessage(new Error("500 boom"), undefined, captured);

		expect(message).toBe("500 boom\nupstream exploded");
	});

	it.each([
		[
			"when param is null",
			{ message: "Access denied", type: "permission_error", param: null, code: "invalid_api_key" },
			"type=permission_error code=invalid_api_key",
		],
		["when only code is present", { message: "Rate limit", code: "1308" }, "code=1308"],
		["when only param is present", { message: "Bad parameter", param: "tools" }, "param=tools"],
	])("labels each present suffix field by name %s", async (_name, error, suffix) => {
		const payload = { error };
		const captured: CapturedHttpErrorResponse = {
			status: 400,
			bodyText: JSON.stringify(payload),
			bodyJson: payload,
		};
		const message = await finalizeErrorMessage(new Error(`400 ${error.message}`), undefined, captured);

		expect(message).toBe(`400 ${error.message} (${suffix})`);
	});
});

describe("pruneHttpRequestDumps", () => {
	const DAY_MS = 24 * 60 * 60 * 1000;
	const now = Date.UTC(2026, 9, 1);

	async function writeDump(dir: string, name: string, bytes: number, ageMs: number): Promise<void> {
		const filePath = path.join(dir, name);
		await Bun.write(filePath, "x".repeat(bytes));
		const mtime = new Date(now - ageMs);
		await fs.utimes(filePath, mtime, mtime);
	}

	it("deletes dumps past the age limit and the oldest dumps beyond the size cap", async () => {
		await using temp = await TempDir.create("omp-http-dumps-");
		const dir = temp.path();
		await writeDump(dir, "newest.json", 400, 1_000);
		await writeDump(dir, "recent.json", 400, DAY_MS);
		await writeDump(dir, "older.json", 400, 2 * DAY_MS);
		await writeDump(dir, "expired.json", 10, 30 * DAY_MS);
		await writeDump(dir, "notes.txt", 5_000, 30 * DAY_MS);

		await pruneHttpRequestDumps(dir, { now, maxAgeMs: 7 * DAY_MS, maxTotalBytes: 1_000 });

		expect((await fs.readdir(dir)).sort()).toEqual(["newest.json", "notes.txt", "recent.json"]);
	});

	it("never deletes the dump it was asked to keep, even past the caps", async () => {
		await using temp = await TempDir.create("omp-http-dumps-keep-");
		const dir = temp.path();
		await writeDump(dir, "just-written.json", 2_000, 0);
		await writeDump(dir, "previous.json", 10, DAY_MS);

		await pruneHttpRequestDumps(dir, { now, maxAgeMs: 7 * DAY_MS, maxTotalBytes: 1_000, keep: "just-written.json" });

		expect(await fs.readdir(dir)).toEqual(["just-written.json"]);
	});
});

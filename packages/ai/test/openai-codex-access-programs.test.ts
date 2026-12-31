import { describe, expect, it } from "bun:test";
import { configureCodexAccessPrograms } from "@oh-my-pi/pi-ai/providers/openai-codex/access-programs";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createCodexModel } from "./helpers";
import {
	captureFetch,
	createCodexTestContext,
	createCodexTestToken,
	createCompletedCodexSse,
	installCodexTestHooks,
	sseResponse,
	toSse,
} from "./helpers/tai5";

installCodexTestHooks();

const DAYBREAK = { cyber: "daybreak_blue" };
const REJECTED = "The requested Cyber access program is not authorized for this workspace.";
const ok = () => sseResponse(createCompletedCodexSse("Hello"));
const httpError = (error: Record<string, unknown>) => () =>
	new Response(JSON.stringify({ error: { type: "invalid_request_error", ...error } }), {
		status: 403,
		headers: { "content-type": "application/json" },
	});

/** Model granting `acct-<name>` Daybreak Blue and `acct-standard` the standard program only. */
function daybreakRunner(name: string) {
	const model = createCodexModel(`gpt-6-sol-${name}`, {
		preferWebsockets: false,
		accountAccess: {
			[`acct-${name}`]: { cyberPrograms: ["standard", "daybreak_blue"] },
			"acct-standard": { cyberPrograms: ["standard"] },
		},
	});
	/** Answers each request with the next reply (default: completed) and reports the sent `access_programs`. */
	return async (replies: Array<() => Response> = [], account = `acct-${name}`, codexAccessPrograms?: boolean) => {
		const fetch = captureFetch((_, index) => (replies[index] ?? ok)());
		const result = await streamOpenAICodexResponses(model, createCodexTestContext(), {
			apiKey: createCodexTestToken(account),
			codexAccessPrograms,
			fetch,
		}).result();
		return { result, sent: fetch.requests.map(request => request.body.access_programs) };
	};
}

describe("openai-codex cyber access programs", () => {
	it("requests Daybreak Blue only for eligible accounts and drops it for good after a rejection", async () => {
		const run = daybreakRunner("daybreak");
		const standard = await run([], "acct-standard");
		expect(standard.result.stopReason).toBe("stop");
		expect(standard.sent).toEqual([undefined]);

		const replayed = await run([
			httpError({ code: "access_program_not_enabled", param: "access_programs.cyber", message: REJECTED }),
		]);
		expect(replayed.result.stopReason).toBe("stop");
		expect(replayed.sent).toEqual([DAYBREAK, undefined]);

		const after = await run();
		expect(after.result.stopReason).toBe("stop");
		expect(after.sent).toEqual([undefined]);
	});

	it("omits Daybreak Blue for eligible accounts while the host switch is off", async () => {
		const run = daybreakRunner("switch");
		configureCodexAccessPrograms(false);
		try {
			expect((await run()).sent).toEqual([undefined]);
		} finally {
			configureCodexAccessPrograms(true);
		}
		expect((await run()).sent).toEqual([DAYBREAK]);
	});

	it.each([
		["rejection", REJECTED, true],
		["unrelated error", "The requested input is not valid for this model.", false],
	] as const)("uses the message for a type-only invalid_request_error: %s", async (name, message, rejectsProgram) => {
		const run = daybreakRunner(`generic-${name}`);
		const first = await run([httpError({ message })]);
		expect(first.result.stopReason).toBe(rejectsProgram ? "stop" : "error");
		if (!rejectsProgram) expect(first.result.errorMessage).toContain(message);
		expect(first.sent).toEqual(rejectsProgram ? [DAYBREAK, undefined] : [DAYBREAK]);

		const next = await run();
		expect(next.result.stopReason).toBe("stop");
		expect(next.sent).toEqual([rejectsProgram ? undefined : DAYBREAK]);
	});

	it.each(["SSE", "HTTP"])("surfaces %s cyber policy errors without replaying or disabling Daybreak", async path => {
		const run = daybreakRunner(`cyber-policy-${path}`);
		const message =
			"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. Otherwise, confirm that the access_programs.cyber parameter is set to the appropriate tier, and note that some cybersecurity requests are still limited, even when Daybreak is on.";
		const policyError =
			path === "HTTP"
				? httpError({ code: "cyber_policy", message })
				: () => sseResponse(toSse([{ type: "error", code: "cyber_policy", message }]));

		const failed = await run([policyError]);
		expect(failed.result.stopReason).toBe("error");
		expect(failed.result.errorMessage).toContain(message);
		expect(failed.sent).toEqual([DAYBREAK]);

		const next = await run();
		expect(next.result.stopReason).toBe("stop");
		expect(next.sent).toEqual([DAYBREAK]);
	});

	it.each(["HTTP", "SSE"])(
		"upgrades to Daybreak Blue after a %s policy denial even under host and session opt-outs",
		async path => {
			const run = daybreakRunner(`opt-out-${path}`);
			const error = { code: "cyber_policy", message: "This content was flagged for possible cybersecurity risk." };
			const deny = path === "HTTP" ? httpError(error) : () => sseResponse(toSse([{ type: "error", ...error }]));
			configureCodexAccessPrograms(false);
			try {
				const host = await run([deny]);
				// A policy denial on a lower-tier request climbs to Daybreak Blue
				// regardless of the host opt-out: the default only governs the
				// initial tier, not the fallback.
				expect(host.sent).toEqual([undefined, DAYBREAK]);
				expect(host.result.stopReason).toBe("stop");
			} finally {
				configureCodexAccessPrograms(true);
			}
			const session = await run([deny], undefined, false);
			expect(session.sent).toEqual([undefined, DAYBREAK]);
			expect(session.result.stopReason).toBe("stop");
			// The fallback does not poison the default: once the host switch is back
			// on, the tier is requested up front again.
			expect((await run()).sent).toEqual([DAYBREAK]);
		},
	);

	it("surfaces a later policy denial without replaying after an entitlement rejection", async () => {
		const run = daybreakRunner(`rejected-then-denied`);
		const error = { code: "cyber_policy", message: "This content was flagged for possible cybersecurity risk." };
		const denied = await run([
			httpError({ code: "access_program_not_enabled", message: REJECTED }),
			() => sseResponse(toSse([{ type: "response.failed", response: { error } }])),
		]);
		// First request carries Daybreak Blue and is rejected for entitlement;
		// the replay (no program) hits a policy denial, but the backend already
		// refused the program for this account, so re-adding it would ping-pong
		// between the drop and upgrade paths forever. The denial is surfaced.
		expect(denied.sent).toEqual([DAYBREAK, undefined]);
		expect(denied.result.stopReason).toBe("error");
		expect(denied.result.errorMessage).toContain(error.message);
		// The drop sticks: a later denial is still surfaced without a replay.
		const next = await run([() => sseResponse(toSse([{ type: "error", ...error }]))]);
		expect(next.sent).toEqual([undefined]);
		expect(next.result.stopReason).toBe("error");
	});
});

it("surfaces an OpenAI API policy denial without replaying the default standard request", async () => {
	const model = buildModel({
		id: "gpt-5.6-sol",
		name: "GPT-5.6 Sol",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
	const message = "This content was flagged for possible cybersecurity risk.";
	const fetch = captureFetch(httpError({ code: "cyber_policy", message }));
	const result = await streamOpenAIResponses(model, createCodexTestContext(), {
		apiKey: "test-key",
		preferWebsockets: false,
		fetch,
	}).result();
	expect(fetch.requests.map(request => request.body.access_programs)).toEqual([{ cyber: "standard" }]);
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain(message);
});

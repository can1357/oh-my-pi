/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { RequestTrace } from "../../../../src/session/request-trace";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../../src/ui/transcript/messages/assistant-message";
import { single } from "./harness";

const T = 1_800_000_000_000;
const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const traces: RequestTrace[] = [];

afterEach(() => {
	for (const trace of traces.splice(0)) trace.end();
	setSystemTime();
});

function reply(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: T,
		...extra,
	};
}

/** A trace begun at `T`; `at(ms)` moves the clock to `T + ms`. */
function trace() {
	setSystemTime(new Date(T));
	const traced = new RequestTrace(model);
	traces.push(traced);
	return { trace: traced, hooks: traced.instrument({}), at: (ms: number) => setSystemTime(new Date(T + ms)) };
}

function rows(model: AssistantMessageModel): string {
	const painted = paintNode(
		staticEnvironment(loadThemeSync("dark")),
		single(<AssistantMessageBlock model={model} />),
		120,
	);
	return stripEscapes(painted.rows.join("\n"));
}

describe("the live connection line", () => {
	test("a request the provider is retrying shows the failure and the retry countdown before any reply", () => {
		const { trace: request, hooks, at } = trace();
		at(4_000);
		hooks.onProviderRetry?.({ at: T + 4_000, attempt: 2, maxAttempts: 11, status: 529, delayMs: 20_000 });
		at(5_000);

		expect(rows({ message: signal(undefined), request: signal(request) })).toContain("529 · retry 2/10 in 19s");
	});

	test("a fast request shows nothing, and a request silent mid-reply reports how long, with its last ping", () => {
		const { trace: request, hooks, at } = trace();
		at(500);
		const fast = rows({ message: signal(undefined), request: signal(request) });
		expect(fast).not.toContain("waiting for a response");

		at(2_000);
		hooks.onSseEvent?.({ event: "content_block_delta", data: "{}", raw: [] });
		const streaming = {
			message: signal(reply([{ type: "text", text: "Walking the PEB" }])),
			request: signal(request),
		};
		at(3_000);
		expect(rows(streaming)).not.toContain(model.id);

		at(40_000);
		hooks.onSseEvent?.({ event: "ping", data: "{}", raw: [] });
		at(45_000);
		expect(rows(streaming)).toContain("no data 43s · ping 5s ago");
	});

	test("expanded, the line lists the request id, timeline and each retry", () => {
		const { trace: request, hooks, at } = trace();
		at(1_000);
		hooks.onProviderRetry?.({ at: T + 1_000, attempt: 1, maxAttempts: 11, status: 529, delayMs: 2_000 });
		at(5_000);
		void hooks.onResponse?.({ status: 200, headers: {}, requestId: "req_011CV8x" });
		at(20_000);
		const painted = rows({ message: signal(undefined), request: signal(request), requestExpanded: true });

		expect(painted).toContain("200 · waiting for the first event 15s");
		expect(painted).toContain("request req_011CV8x");
		expect(painted).toContain("headers +2.0s (200)");
		expect(painted).toContain("retry 1/10 · 529 · waited 2.0s");
	});

	test("a settled reply drops the line even while its trace is open", () => {
		const { trace: request, at } = trace();
		at(30_000);

		expect(rows({ message: signal(reply([])), request: signal(request), finalized: true })).not.toContain(
			"waiting for a response",
		);
	});
});

describe("the settled request note", () => {
	test("a reply whose request retried or went silent keeps a note; a healthy one keeps none", () => {
		const retried = reply([{ type: "text", text: "done" }], {
			providerRetries: [{ at: T, attempt: 1, maxAttempts: 11, status: 529, delayMs: 8_000 }],
			longestSilenceMs: 95_000,
		});
		const healthy = reply([{ type: "text", text: "done" }], { ttft: 1_800, duration: 9_000 });

		expect(rows({ message: signal(retried), finalized: true })).toContain(
			"1 provider retry (529) · stream silent 1m35s",
		);
		expect(rows({ message: signal(healthy), finalized: true })).not.toMatch(
			/provider retr|stream silent|first token/,
		);
	});
});

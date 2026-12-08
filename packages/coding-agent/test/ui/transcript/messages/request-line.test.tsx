/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createRoot, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { RequestMonitor, RequestTrace } from "../../../../src/session/request-trace";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../../src/ui/transcript/messages/assistant-message";
import { RequestReport } from "../../../../src/ui/transcript/messages/request-line";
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
	test("a request still retrying after ten seconds shows the failure and the retry countdown before any reply", () => {
		const { trace: request, hooks, at } = trace();
		at(8_000);
		hooks.onProviderRetry?.({ at: T + 8_000, attempt: 2, maxAttempts: 11, status: 529, delayMs: 20_000 });
		at(9_000);
		const early = rows({ message: signal(undefined), request: signal(request) });
		expect(early).not.toContain("retry 2/10");
		at(12_000);

		expect(rows({ message: signal(undefined), request: signal(request) })).toContain("529 · retry 2/10 in 16s");
	});

	test("a request answering within ten seconds shows nothing; one silent mid-reply reports how long, with its last ping", () => {
		const { trace: request, hooks, at } = trace();
		at(9_500);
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

	test("an expanded line still leaves once data resumes and the reply shows thinking", () => {
		const { trace: request, hooks, at } = trace();
		at(1_000);
		hooks.onSseEvent?.({ event: "response.reasoning_summary_part.added", data: "{}", raw: [] });
		const thinking = reply([
			{ type: "thinking", thinking: "**Diagnosing ETW create counts**", thinkingSignature: "x" },
		]);
		const open = { message: signal(thinking), request: signal(request), requestExpanded: true };
		at(20_000);
		expect(rows(open)).toContain("no data 19s");

		at(21_000);
		hooks.onSseEvent?.({ event: "response.reasoning_summary_text.delta", data: "{}", raw: [] });
		at(22_000);
		expect(rows(open)).not.toContain(model.id);
	});

	test("a settled reply drops the line even while its trace is open", () => {
		const { trace: request, at } = trace();
		at(30_000);

		expect(rows({ message: signal(reply([])), request: signal(request), finalized: true })).not.toContain(
			"waiting for a response",
		);
	});
});

describe("/debug request", () => {
	function report(monitor: RequestMonitor): string {
		return createRoot(dispose => {
			const painted = paintNode(
				staticEnvironment(loadThemeSync("dark")),
				single(<RequestReport monitor={monitor} />),
				120,
			);
			dispose();
			return stripEscapes(painted.rows.join("\n"));
		});
	}

	test("follows the session's latest request with its headers, and keeps it once it ended", () => {
		setSystemTime(new Date(T));
		const monitor = new RequestMonitor();
		expect(report(monitor)).toContain("No request yet");

		const request = monitor.begin(model);
		const hooks = request.instrument({});
		setSystemTime(new Date(T + 2_000));
		void hooks.onResponse?.({ status: 200, headers: { "cf-ray": "8f1e" }, requestId: "req_1" });
		setSystemTime(new Date(T + 15_000));
		const live = report(monitor);
		expect(live).toContain("200 · waiting for the first event 13s");
		expect(live).toContain("cf-ray: 8f1e");

		monitor.finish(reply([]));
		setSystemTime(new Date(T + 20_000));
		const ended = report(monitor);
		expect(ended).toContain("ended 5s ago");
		expect(ended).toContain("took 15.0s");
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

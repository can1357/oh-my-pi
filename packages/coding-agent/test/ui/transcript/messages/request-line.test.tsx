/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { RequestMonitor, RequestTrace } from "../../../../src/session/request-trace";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
} from "../../../../src/ui/transcript/messages/assistant-message";
import { requestDiagnostics } from "../../../../src/ui/transcript/messages/request-line";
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
	const traced = RequestTrace.forModel(model);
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
	test("a pending retry shows its failure and remaining countdown at a minute", () => {
		const { trace: request, hooks, at } = trace();
		at(50_000);
		hooks.onProviderRetry?.({ at: T + 50_000, attempt: 2, maxAttempts: 11, status: 529, delayMs: 20_000 });
		at(59_999);
		const early = rows({ message: signal(undefined), request: signal(request) });
		expect(early).not.toContain("retry 2/10");
		at(60_000);

		expect(rows({ message: signal(undefined), request: signal(request) })).toContain("529 · retry 2/10 in 10s");
	});

	test("a configured delay shows the line sooner, and silence under a reply's content only once it lasts that delay", () => {
		const { trace: request, hooks, at } = trace();
		at(2_000);
		hooks.onSseEvent?.({ event: "content_block_delta", data: "{}", raw: [] });
		const streaming = {
			message: signal(reply([{ type: "text", text: "Walking the PEB" }])),
			request: signal(request),
			requestDelayMs: 30_000,
		};
		at(31_000);
		expect(rows(streaming)).not.toContain("no data");
		at(32_000);
		expect(rows(streaming)).toContain("no data 30s");

		const { trace: waiting, at: later } = trace();
		later(30_000);
		expect(rows({ message: signal(undefined), request: signal(waiting), requestDelayMs: 30_000 })).toContain(
			"waiting for a response 30s",
		);
	});

	test("a fast reply shows no line; a silent stream reports the gap and its last ping", () => {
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
		expect(rows(streaming)).not.toContain("receiving");

		at(45_000);
		expect(rows(streaming)).not.toContain("no data");
		at(60_000);
		hooks.onSseEvent?.({ event: "ping", data: "{}", raw: [] });
		at(65_000);
		expect(rows(streaming)).toContain("no data 1m3s · ping 5s ago");
	});

	test("expanded, the line lists the request id, timeline and each retry", () => {
		const { trace: request, hooks, at } = trace();
		at(1_000);
		hooks.onProviderRetry?.({ at: T + 1_000, attempt: 1, maxAttempts: 11, status: 529, delayMs: 2_000 });
		at(5_000);
		void hooks.onResponse?.({ status: 200, headers: {}, requestId: "req_011CV8x" });
		at(60_000);
		const painted = rows({ message: signal(undefined), request: signal(request), requestExpanded: true });

		expect(painted).toContain("200 · waiting for the first event 55s");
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
		at(60_999);
		expect(rows(open)).not.toContain(model.id);
		at(61_000);
		expect(rows(open)).toContain("no data 1m");
		hooks.onSseEvent?.({ event: "response.reasoning_summary_text.delta", data: "{}", raw: [] });
		at(62_000);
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

describe("the settled request note", () => {
	test("hiding warnings leaves the reply and live status intact", () => {
		const message = reply([{ type: "text", text: "done" }], {
			ttft: 70_000,
			longestSilenceMs: 95_000,
			providerRetries: [{ at: T, attempt: 1, maxAttempts: 11, status: 529, delayMs: 8_000 }],
		});
		const showRequestWarnings = signal(true);
		const block = {
			message: signal(message),
			finalized: true,
			showRequestWarnings,
			servedModelMismatch: { requested: model.id, served: "claude-haiku-4-5", provider: model.provider },
		};
		expect(rows(block)).toContain("claude-haiku-4-5");
		expect(rows(block)).toContain("first token after 1m10s");
		showRequestWarnings.set(false);
		const hidden = rows(block);
		expect(hidden).toContain("done");
		expect(hidden).not.toMatch(/provider retry|stream silent|first token|claude-haiku-4-5/);
		const { trace: request, at } = trace();
		at(65_000);
		expect(rows({ message: signal(undefined), request: signal(request), showRequestWarnings })).toContain(
			"waiting for a response",
		);
	});

	test("hiding the retry note keeps the final error visible", () => {
		const message = reply([], {
			stopReason: "error",
			errorMessage: "Service unavailable",
			providerRetries: [{ at: T, attempt: 1, maxAttempts: 2, status: 503, delayMs: 1_000 }],
		});
		const block = { message: signal(message), finalized: true };
		expect(rows(block)).toContain("1 provider retry (503)");

		const hidden = rows({ ...block, showRequestWarnings: false });
		expect(hidden).toContain("Service unavailable");
		expect(hidden).not.toContain("provider retry");
	});

	test("debug retains served identity and first-token time on the matching request and its mirror", () => {
		setSystemTime(new Date(T));
		const monitor = new RequestMonitor();
		const mirror = new RequestMonitor();
		const request = monitor.begin(model);
		request.subscribe(() => mirror.mirror(request.capture(), () => {}));
		request.instrument({}).onSseEvent?.({ event: "start", data: "{}", raw: [] });
		expect(mirror.live?.id).toBe(request.id);
		setSystemTime(new Date(T + 95_000));
		monitor.finish(reply([], { upstreamModel: "claude-haiku-4-5", upstreamProvider: "gateway", ttft: 70_000 }));
		expect(mirror.live).toBeUndefined();
		for (const trace of [monitor.last, mirror.last]) {
			const report = requestDiagnostics(trace!);
			expect(report).toContain(model.id);
			expect(report).toContain("claude-haiku-4-5");
			expect(report).toContain("gateway");
			expect(report).toContain("first token 1m10s");
			expect(report).toContain("stream silent 1m35s");
		}

		monitor.begin(model);
		monitor.finish(reply([]));
		expect(requestDiagnostics(monitor.last!)).not.toMatch(/claude-haiku-4-5|gateway|first token 1m10s/);
	});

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

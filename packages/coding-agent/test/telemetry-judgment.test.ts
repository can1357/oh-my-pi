import { afterEach, describe, expect, it } from "bun:test";
import { recordJudgmentTelemetry, recordManualChatTelemetry, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import type { Usage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { JudgmentAttr, withJudgmentAttributes } from "../src/telemetry-judgment";

const exporter = new InMemorySpanExporter();
const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] }).getTracer("judgment");

const usage = (cost: number): Usage => ({
	input: 10,
	output: 5,
	cacheRead: 2,
	cacheWrite: 3,
	totalTokens: 20,
	cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});

function span(name: string) {
	const found = exporter.getFinishedSpans().find(s => s.name === name);
	if (!found) throw new Error(`no span ${name}`);
	return found.attributes;
}

afterEach(() => exporter.reset());

describe("withJudgmentAttributes", () => {
	it("splits cached input, reports a known cost and stamps the trace session and user", async () => {
		const config = withJudgmentAttributes({
			tracer,
			userId: "u-1",
			sessionId: "root-session",
			costEstimator: () => ({ usd: 0.25 }),
		});
		const telemetry = resolveTelemetry(config, "child-conversation");
		const model = createMockModel({ id: "mock-model", provider: "mock-provider" });
		await recordManualChatTelemetry(telemetry, { model, usage: usage(0), finishReason: "stop", stepNumber: 0 });

		expect(span("chat mock-model")).toMatchObject({
			[JudgmentAttr.UsageNonCachedInputTokens]: 10,
			[JudgmentAttr.UsageCacheReadInputTokens]: 2,
			[JudgmentAttr.UsageCacheCreationInputTokens]: 3,
			[JudgmentAttr.UsageTotalCostUsd]: 0.25,
			[JudgmentAttr.SessionId]: "root-session",
			[JudgmentAttr.CustomerUserId]: "u-1",
		});
	});

	it("leaves the cost to Judgment when omp priced the call at zero", async () => {
		const telemetry = resolveTelemetry(withJudgmentAttributes({ tracer }), "conversation");
		await recordJudgmentTelemetry(telemetry, {
			provider: "mock-provider",
			model: "unpriced-judge",
			purpose: "test",
			usage: usage(0),
			stopReason: "stop",
			startTime: Date.now(),
		});

		const attrs = span("judgment unpriced-judge");
		expect(attrs[JudgmentAttr.UsageNonCachedInputTokens]).toBe(10);
		expect(attrs[JudgmentAttr.UsageTotalCostUsd]).toBeUndefined();
	});
});

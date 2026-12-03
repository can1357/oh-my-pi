import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { AgentSession } from "../src/session/agent-session";
import { AuthStorage } from "../src/session/auth-storage";
import { SessionManager } from "../src/session/session-manager";
import { advisorHarness, user } from "./helpers/tcodingagen25";

describe("advisor trace parenting", () => {
	const exporter = new InMemorySpanExporter();
	const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
	const tracer = provider.getTracer("advisor-test");
	let ownsContextManager = false;

	beforeAll(() => {
		const manager = new AsyncLocalStorageContextManager().enable();
		ownsContextManager = context.setGlobalContextManager(manager);
		if (!ownsContextManager) manager.disable();
	});

	afterAll(async () => {
		if (ownsContextManager) context.disable();
		await provider.shutdown();
	});

	it("parents scheduled and manually flushed reviews to the primary runs they cover", async () => {
		const temp = TempDir.createSync("@pi-advisor-telemetry-");
		const auth = await AuthStorage.create(":memory:");
		auth.keys.setRuntime("anthropic", "test-key");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const primary = createMockModel({ handler: () => ({ content: ["answer"], stopReason: "stop" }) });
		const advisor = createMockModel({ handler: () => ({ content: [], stopReason: "stop" }) });
		const settings = Settings.isolated({
			"advisor.reviewInterval": 2,
			"advisor.syncBacklog": "off",
			"compaction.enabled": false,
		});
		settings.setModelRole("advisor", `anthropic/${model.id}`);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: primary.stream,
				telemetry: { tracer, agent: { id: "primary", name: "primary" } },
			}),
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: new ModelRegistry(auth, temp.join("models.yml")),
			advisorStreamFn: advisor.stream,
		});
		try {
			expect(session.setAdvisorEnabled(true)).toBe(true);
			await session.prompt("first, held for cadence");
			await session.prompt("second, scheduled");
			expect(await session.waitForAdvisorCatchup(1_000)).toBe(true);
			await session.prompt("third, held until flushed");
			const unrelated = tracer.startSpan("unrelated request");
			context.with(trace.setSpan(ROOT_CONTEXT, unrelated), () => session.prepareForHeadlessAdvisorDrain());
			unrelated.end();
			expect(await session.waitForAdvisorCatchup(1_000)).toBe(true);

			const spans = exporter.getFinishedSpans();
			const primaryRuns = spans.filter(span => span.name === "invoke_agent primary");
			const reviews = spans.filter(
				span => span.name.startsWith("invoke_agent ") && span.name !== "invoke_agent primary",
			);
			expect(primaryRuns).toHaveLength(3);
			expect(reviews.map(span => span.parentSpanContext?.spanId)).toEqual([
				primaryRuns[1]!.spanContext().spanId,
				primaryRuns[2]!.spanContext().spanId,
			]);
		} finally {
			await session.dispose();
			auth.close();
			await temp.remove();
		}
	});

	it("keeps the captured parent when deferred work is rescheduled, but not for historical input", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const parents: Array<string | undefined> = [];
		const maintenanceParents: Array<string | undefined> = [];
		const descriptionParents: Array<string | undefined> = [];
		const activeParent = () => trace.getSpan(context.active())?.spanContext().spanId;
		const h = advisorHarness({
			prompt: async () => {
				parents.push(activeParent());
				if (parents.length === 1) {
					started.resolve();
					await release.promise;
				}
			},
			host: {
				telemetryEnabled: true,
				maintainContext: async () => {
					maintenanceParents.push(activeParent());
					return false;
				},
				prepareImageDescriptions: async () => {
					descriptionParents.push(activeParent());
				},
			},
		});
		const primary = tracer.startSpan("source primary run");
		const unrelated = tracer.startSpan("unrelated caller");
		try {
			h.runtime.onTurnEnd(h.messages, { parentContext: trace.setSpan(ROOT_CONTEXT, primary) });
			await started.promise;
			expect(h.runtime.supersede()).toBe(true);
			release.resolve();
			expect(await h.runtime.waitForCatchup(1_000, 1)).toBe(true);
			const caller = trace.setSpan(ROOT_CONTEXT, unrelated);
			context.with(caller, () => h.runtime.flushHeld());
			expect(await h.runtime.waitForCatchup(1_000, 1)).toBe(true);
			h.messages.push(user("historical snapshot", 2));
			context.with(caller, () => h.runtime.onTurnEnd());
			expect(await h.runtime.waitForCatchup(1_000, 1)).toBe(true);
			expect(parents).toEqual([primary.spanContext().spanId, primary.spanContext().spanId, undefined]);
			expect(maintenanceParents).toEqual(parents);
			expect(descriptionParents).toEqual(parents);
		} finally {
			release.resolve();
			h.runtime.dispose();
			primary.end();
			unrelated.end();
		}
	});
});

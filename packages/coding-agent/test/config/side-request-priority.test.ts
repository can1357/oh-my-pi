/**
 * Contract: session-owned side requests (job widgets, captions) carry the
 * session's `providers.requestPriority`. `completeSideRequest` dispatches
 * through `instrumentedCompleteSimple` rather than the session's
 * settings-aware stream fn, so the priority must be resolved onto its stream
 * options explicitly — otherwise a subagent session's widgets queue at the
 * neutral priority 1 and can win ahead of a foreground request on a capped
 * provider, and a main session's configured priority is ignored.
 */
import { describe, expect, it } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { __providerInFlightForTesting, streamSimple } from "@oh-my-pi/pi-ai/stream";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { AuthStorage } from "../../src/session/auth-storage";
import { completeSideRequest } from "../../src/session/side-request";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] };

/** A gated custom api: every dispatched request parks until its gate opens. */
function gatedApi() {
	const started: Array<{ priority: number | undefined }> = [];
	const gates: Array<PromiseWithResolvers<void>> = [];
	registerCustomApi("side-priority-api", (model: Model, context: Context, options?: SimpleStreamOptions) => {
		started.push({ priority: options?.requestPriority });
		const gate = Promise.withResolvers<void>();
		gates.push(gate);
		const stream = new AssistantMessageEventStream();
		void gate.promise.then(() => {
			const message = createAssistantMessage("ok");
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	});
	return {
		started,
		openGates: () => {
			for (const gate of gates.splice(0)) gate.resolve();
		},
	};
}

/** Poll an observable until it changes, bounded; not a sleep-based wait. */
async function until<T>(probe: () => T, expect: (value: T) => boolean): Promise<T> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const value = probe();
		if (expect(value)) return value;
		if (Date.now() > deadline) throw new Error("Timed out waiting for the api to dispatch");
		await Bun.sleep(5);
	}
}

describe("side request queue priority", () => {
	it("queues the session's widgets and captions at its configured priority, behind a foreground request", async () => {
		await using dir = await TempDir.create("side-priority-");
		const api = gatedApi();
		const auth = await AuthStorage.create(dir.join("auth.db"));
		auth.keys.setRuntime("side-priority", "test-key");
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		registry.registerProvider("side-priority", {
			api: "side-priority-api",
			apiKey: "test-key",
			baseUrl: "https://side-priority.example/v1",
			models: [
				{
					id: "probe",
					name: "Probe",
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 4096,
					maxTokens: 1024,
				},
			],
		});
		const model = registry.find("side-priority", "probe")!;
		// A session configured like a subagent: its side requests must queue at 0.
		const settings = Settings.isolated({
			"providers.requestPriority": 0,
			"providers.maxInFlightRequests": { "side-priority": 1 },
		});
		settings.setModelRole("tiny", "side-priority/probe");

		// One foreground request streams (parked); the session's side request and
		// another foreground request queue behind it on the capped lane.
		const holder = streamSimple(model, context, {
			apiKey: "test-key",
			requestPriority: 1,
			maxInFlightRequests: { "side-priority": 1 },
		}).result();
		await until(
			() => api.started.length,
			count => count === 1,
		);

		const queued = new Promise<void>(resolve => {
			let waits = 0;
			__providerInFlightForTesting.setWaitObserver(() => {
				if (++waits >= 2) resolve();
			});
		});
		const side = completeSideRequest(
			{
				settings,
				modelRegistry: registry,
				sessionId: () => "session-1",
				// The session's stream-option preparation, as the SDK passes it: applies
				// providers.maxInFlightRequests to side requests. The resolved priority
				// must survive it (spread), so the request contends on the same lane.
				prepareStreamOptions: (options, provider) => ({
					...options,
					maxInFlightRequests: { [provider]: 1 },
				}),
			},
			{
				role: "tiny",
				systemPrompt: "you are a widget",
				prompt: "render",
				maxTokens: 32,
				oneshotKind: "job_widget",
			},
			new AbortController().signal,
		);
		const foreground = streamSimple(model, context, {
			apiKey: "test-key",
			requestPriority: 1,
			maxInFlightRequests: { "side-priority": 1 },
		}).result();
		await queued;
		__providerInFlightForTesting.setWaitObserver(undefined);

		// The lane frees: the foreground request (priority 1) is granted before
		// the session's backgrounded side request (priority 0).
		api.openGates();
		await holder;
		await until(
			() => api.started.length,
			count => count === 2,
		);
		expect(api.started[1]!.priority).toBe(1);
		api.openGates();
		await foreground;
		await until(
			() => api.started.length,
			count => count === 3,
		);
		expect(api.started[2]!.priority).toBe(0);
		api.openGates();
		await side;

		clearCustomApis();
		auth.close();
	}, 20_000);
});

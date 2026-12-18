/**
 * Contract: a session's provider-slot priority comes from
 * `providers.requestPriority` (default 1), resolved onto every request the
 * session drives by `createSettingsAwareStreamFn`, and an explicit
 * `requestPriority` on a request still wins. `providers.prioritizeForegroundRequests`
 * (default off) makes `createSubagentSettings` pin subagent sessions to 0 so
 * they queue behind the root session's requests.
 *
 * The scheduling assertions are grant order on a real one-slot lane, not
 * captured options: a limiter that ignored the resolved priority fails them.
 * The subagent pin itself is a settings contract on `createSubagentSettings`,
 * covered by direct reads below.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { __providerInFlightForTesting, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { Settings } from "../../src/config/settings";
import { createSubagentSettings } from "../../src/task/executor";
import { createSettingsAwareStreamFn } from "../../src/session/settings-stream-fn";
import { cfgProvidersRequestPriority } from "../../src/session/settings";

const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hi", timestamp: 0 }] };

afterEach(() => {
	clearCustomApis();
	__providerInFlightForTesting.setWaitObserver(undefined);
});

/** A mock whose calls park until released, recording their dispatch order. */
function gatedMock(provider = "priority-behavior") {
	const dispatches: number[] = [];
	const gates: Array<PromiseWithResolvers<void>> = [];
	let calls = 0;
	const model = createMockModel({
		provider,
		handler: async () => {
			const call = ++calls;
			dispatches.push(call);
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			await gate.promise;
			return { content: [{ type: "text", text: `reply ${call}` }] };
		},
	});
	return {
		model,
		dispatches,
		/** Poll the dispatch order, bounded — an observable, not a fixed sleep. */
		async waitDispatches(count: number): Promise<void> {
			const deadline = Date.now() + 10_000;
			while (dispatches.length < count) {
				if (Date.now() > deadline) throw new Error(`Timed out waiting for dispatch ${count}`);
				await Bun.sleep(5);
			}
		},
		open: () => {
			for (const gate of gates.splice(0)) gate.resolve();
		},
	};
}

/** Wait until exactly `count` requests wait for the lane, deterministically. */
function awaitWaiters(count: number): Promise<void> {
	return new Promise(resolve => {
		let waits = 0;
		__providerInFlightForTesting.setWaitObserver(() => {
			if (++waits >= count) resolve();
		});
	});
}

describe("providers.requestPriority", () => {
	it("defaults to 1, and subagent sessions pin 0 only while prioritizeForegroundRequests is on", () => {
		expect(cfgProvidersRequestPriority.get(Settings.isolated())).toBe(1);
		// The default is FIFO for everyone: a subagent inherits the root's level.
		const plainRoot = Settings.isolated();
		const plainSub = createSubagentSettings(plainRoot);
		expect(cfgProvidersRequestPriority.get(plainSub)).toBe(1);
		// The mode pins subagents (and their nested children) behind the root.
		const root = Settings.isolated({ "providers.prioritizeForegroundRequests": true });
		const sub = createSubagentSettings(root);
		const nested = createSubagentSettings(sub);
		expect(cfgProvidersRequestPriority.get(root)).toBe(1);
		expect(cfgProvidersRequestPriority.get(sub)).toBe(0);
		// Nested subagents hold the same 0 as their parent subagent: FIFO between them.
		expect(cfgProvidersRequestPriority.get(nested)).toBe(0);
	});

	it("grants a foreground request before one queued at the session's configured priority", async () => {
		registerMockApi();
		const mock = gatedMock();
		// The session configures priority 0; the settings-aware fn must resolve it
		// onto its requests so a foreground request (priority 1) beats them.
		const settings = Settings.isolated({ "providers.requestPriority": 0 });
		const streamFn = createSettingsAwareStreamFn(settings);

		const holder = streamSimple(mock.model, context, {
			requestPriority: 1,
			maxInFlightRequests: { "priority-behavior": 1 },
		}).result();
		await mock.waitDispatches(1);
		const queued = awaitWaiters(2);
		const backgrounded = (async () =>
			(
				await streamFn(mock.model, context, {
					maxInFlightRequests: { "priority-behavior": 1 },
				})
			).result())();
		const foreground = streamSimple(mock.model, context, {
			requestPriority: 1,
			maxInFlightRequests: { "priority-behavior": 1 },
		}).result();
		await queued;

		mock.open();
		await holder;
		// The lane frees: the foreground request (priority 1) is granted before
		// the session's backgrounded one (priority 0) — two dispatches total, the
		// foreground's among them.
		await mock.waitDispatches(2);
		mock.open();
		await foreground;
		await mock.waitDispatches(3);
		mock.open();
		await backgrounded;
	}, 20_000);

	it("lets an explicit requestPriority beat the session's configured priority", async () => {
		registerMockApi();
		const mock = gatedMock();
		// The session configures 5; an explicit 0 on one request must lose to it,
		// and the plain request must carry the configured 5.
		const settings = Settings.isolated({ "providers.requestPriority": 5 });
		const streamFn = createSettingsAwareStreamFn(settings);

		const holder = streamSimple(mock.model, context, {
			requestPriority: 5,
			maxInFlightRequests: { "priority-behavior": 1 },
		}).result();
		await mock.waitDispatches(1);
		const queued = awaitWaiters(2);
		const configured = (async () =>
			(
				await streamFn(mock.model, context, {
					maxInFlightRequests: { "priority-behavior": 1 },
				})
			).result())();
		const explicit = (async () =>
			(
				await streamFn(mock.model, context, {
					requestPriority: 0,
					maxInFlightRequests: { "priority-behavior": 1 },
				})
			).result())();
		await queued;

		mock.open();
		await holder;
		// The configured (5) request is granted before the explicit 0 one.
		await mock.waitDispatches(2);
		mock.open();
		await configured;
		await mock.waitDispatches(3);
		mock.open();
		await explicit;
	}, 20_000);
});

/**
 * Issue #4359: plan-mode compaction passes its guidance as `internalGuidance`, which directs the native summarizer
 * but never reaches the public `session_before_compact` hook (extensions read `customInstructions` as user focus).
 */
import { describe, expect, it, vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { SessionManager } from "../src/session/session-manager";
import { convertToLlm } from "../src/session/messages";
import { compactionResult, inlineExtensionRunner, useSessionHarness } from "./helpers/agent-session-8";

const USER_FOCUS = "focus on the auth refactor";
const PLAN_GUIDANCE = "distill the plan-mode discussion";

describe("AgentSession plan-mode compaction hook contract (issue #4359)", () => {
	const harness = useSessionHarness();

	it.each([
		["keeps internal guidance out of the hook", undefined, PLAN_GUIDANCE, undefined, PLAN_GUIDANCE],
		["forwards a user focus to hook and summarizer", USER_FOCUS, undefined, USER_FOCUS, USER_FOCUS],
		["prefers internal guidance in the summarizer only", USER_FOCUS, PLAN_GUIDANCE, USER_FOCUS, PLAN_GUIDANCE],
	] as const)("%s", async (_label, customInstructions, internalGuidance, hookSees, summarizerSees) => {
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation(async preparation => compactionResult(preparation));
		const hookSaw: Array<string | undefined> = [];
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const extensionRunner = await inlineExtensionRunner(harness, sessionManager, pi => {
			pi.on("session_before_compact", event => {
				hookSaw.push(event.customInstructions);
			});
		});
		const { session } = harness.create({
			mock: { handler: { content: ["done"] } },
			sessionManager,
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
			},
			agent: { convertToLlm },
			config: { extensionRunner },
		});
		await session.prompt("plan out the change");
		await session.prompt("here is the discovery I did while planning");

		await session.compact(customInstructions, internalGuidance && { internalGuidance });

		expect(hookSaw).toEqual([hookSees]);
		expect(compactSpy.mock.calls.map(call => call[3])).toEqual([summarizerSees]);
	});
});

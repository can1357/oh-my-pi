import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Effort, type Message } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgPrewalkEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sonnet, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

const isCustom = (customType: string) => (message: AgentMessage) =>
	message.role === "custom" && message.customType === customType;
const isPlan = isCustom("prewalk-plan");
const isContinuation = isCustom("prewalk-continue");
/** todo then write, then a final reply: the turn shape that triggers a prewalk handoff. */
const todoWriteDone: MockResponse[] = [toolCallResponse("todo"), toolCallResponse("write"), { content: ["done"] }];

describe("AgentSession /prewalk off", () => {
	const harness = useSessionHarness();
	const primary = sonnet();
	const target = getBundledModel("anthropic", "claude-sonnet-4-6")!;
	const primaryId = `${primary.provider}/${primary.id}`;
	const targetId = `${target.provider}/${target.id}`;

	function createSession(responses: MockResponse[], startupArm = false) {
		const requested: string[] = [];
		const contexts: Message[][] = [];
		const created = harness.create({
			mock: { responses },
			tools: ["todo", "write"].map(name => ({
				name,
				label: name,
				description: name,
				parameters: type({}),
				execute: async () => ({ content: [{ type: "text" as const, text: name }] }),
			})),
			settings: {
				"prewalk.enabled": true,
				modelRoles: { default: `${primaryId}:medium`, smol: `${targetId}:medium` },
			},
			agent: {
				convertToLlm,
				streamFn: (model, context, options) => {
					requested.push(`${model.provider}/${model.id}`);
					contexts.push(structuredClone(context.messages));
					return created.mock.stream(model, context, options);
				},
			},
			config: {
				thinkingLevel: Effort.Medium,
				prewalk: startupArm ? { target, thinkingLevel: Effort.Medium } : undefined,
			},
		});
		const { session, sessionManager, settings } = created;
		const ctx = {
			session,
			sessionManager,
			settings,
			collabGuest: false,
			showStatus: vi.fn(),
			showWarning: vi.fn(),
			composer: { clearDraft: vi.fn() },
			refreshSlashCommandState: vi.fn(),
		} as unknown as InteractiveModeContext;
		const run = (command: string) => executeBuiltinSlashCommand(command, { ctx });
		return { ...created, run, requested, contexts };
	}

	it("cancels a startup arm idempotently, even when @smol no longer resolves, and keeps the active model", async () => {
		const { session, settings, run, requested } = createSession(todoWriteDone, true);
		settings.setModelRole("smol", "anthropic/missing-prewalk-model");

		await run("/prewalk off");
		await run("/prewalk off");
		expect(session.getPrewalkState()).toBeUndefined();
		expect(cfgPrewalkEnabled.get(settings)).toBe(true);

		await session.prompt("do the task");
		expect(requested).toEqual(Array(3).fill(primaryId));
		expect(session.model?.id).toBe(primary.id);
		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it("does not roll back the active model when canceled after a completed handoff", async () => {
		const { session, run, requested } = createSession([
			...todoWriteDone,
			toolCallResponse("write", {}, "second-write"),
			{ content: ["second done"] },
		]);
		await run("/prewalk");
		await session.prompt("first task");
		expect(session.model?.id).toBe(target.id);

		await run("/prewalk off");
		await session.prompt("second task");
		expect(requested.slice(3)).toEqual(Array(2).fill(targetId));
		expect(session.model?.id).toBe(target.id);
	});

	it("retains delivered continuation history while canceling only pending prewalk steering after rearming", async () => {
		const { session, agent, settings, sessionManager, run, requested, contexts } = createSession([
			toolCallResponse("todo", {}, "first-todo"),
			{ content: ["Plan captured, starting now."] },
			toolCallResponse("write", {}, "first-write"),
			{ content: ["first done"] },
			...todoWriteDone,
		]);
		await run("/prewalk");
		await session.prompt("first task");
		const delivered = agent.state.messages.filter(isContinuation);
		expect(delivered).toHaveLength(1);
		expect(session.model?.id).toBe(target.id);

		settings.setModelRole("smol", `${primaryId}:medium`);
		await run("/prewalk");
		expect(session.getPrewalkState()?.target.id).toBe(primary.id);
		const snapshot = () => ({
			model: session.model,
			thinkingLevel: session.thinkingLevel,
			defaultRole: settings.getModelRole("default"),
			smolRole: settings.getModelRole("smol"),
		});
		const before = snapshot();
		// Steering a turn end queued for the new cycle and not yet delivered.
		const pending = (customType: string, content: string): AgentMessage => ({
			role: "custom",
			customType,
			content,
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		});
		const pendingPlan = pending("prewalk-plan", "Pending plan nudge for the new prewalk cycle.");
		const pendingContinuation = pending("prewalk-continue", "Pending continuation for the new prewalk cycle.");
		const ordinarySteering: AgentMessage = { role: "user", content: "Keep this steering.", timestamp: Date.now() };
		agent.steer(pendingPlan);
		agent.steer(pendingContinuation);
		agent.steer(ordinarySteering);

		await run("/prewalk off");
		expect(session.getPrewalkState()).toBeUndefined();
		expect(agent.peekSteeringQueue()).toEqual([ordinarySteering]);
		expect(agent.state.messages.some(isPlan)).toBe(false);
		const rebuilt = sessionManager.buildSessionContext().messages;
		expect(rebuilt.filter(isContinuation)).toEqual(delivered);
		expect(convertToLlm(agent.state.messages)).toEqual(convertToLlm(rebuilt));

		const nextRequest = contexts.length;
		await session.prompt("second task without prewalk");
		const subsequent = contexts.slice(nextRequest);
		for (const context of subsequent) {
			expect(context).toEqual(expect.arrayContaining(convertToLlm(delivered)));
			for (const message of convertToLlm([pendingContinuation, pendingPlan])) {
				expect(context).not.toContainEqual(message);
			}
		}
		expect(subsequent.at(-1)).toEqual(expect.arrayContaining(convertToLlm([ordinarySteering])));
		expect(requested.slice(nextRequest)).toEqual(Array(subsequent.length).fill(targetId));
		expect(snapshot()).toEqual(before);
		expect(sessionManager.buildSessionContext().messages.filter(isContinuation)).toEqual(delivered);
	});

	it("rejects an extra off argument without canceling the pending handoff", async () => {
		const { session, run, requested } = createSession(todoWriteDone, true);
		await run("/prewalk off extra");
		expect(session.getPrewalkState()?.target.id).toBe(target.id);
		await session.prompt("do the task");
		expect(requested).toEqual([primaryId, primaryId, targetId]);
		expect(session.model?.id).toBe(target.id);
	});
});

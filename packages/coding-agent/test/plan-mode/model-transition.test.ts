import { expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ResolvedModelRoleValue } from "../../src/config/model-resolver";
import { resolvePlanModelTransition } from "../../src/plan-mode/model-transition";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";

const model = (provider: string, id: string): Model => ({ provider, id }) as unknown as Model;

const resolved = (
	m: Model | undefined,
	thinking?: ResolvedModelRoleValue["thinkingLevel"],
): ResolvedModelRoleValue => ({
	model: m,
	thinkingLevel: thinking,
	explicitThinkingLevel: thinking !== undefined,
	warning: undefined,
});

const current = model("openai", "gpt");
const plan = model("anthropic", "opus");

it.each([
	[false, undefined],
	[true, undefined],
	[false, ThinkingLevel.High],
] as const)("#5657: moves to the reassigned plan model (streaming=%p, effort=%p)", (deferred, thinkingLevel) => {
	expect(resolvePlanModelTransition(current, resolved(plan, thinkingLevel), deferred)).toEqual({
		kind: "apply",
		model: plan,
		thinkingLevel,
		deferred,
	});
});

it("keeps the active model and only applies an explicit effort", () => {
	const sameModel = model("anthropic", "opus");
	expect(resolvePlanModelTransition(plan, resolved(sameModel, AUTO_THINKING), false)).toEqual({
		kind: "thinking",
		thinkingLevel: AUTO_THINKING,
	});
	expect(resolvePlanModelTransition(plan, resolved(sameModel), false)).toEqual({ kind: "none" });
	expect(resolvePlanModelTransition(plan, resolved(sameModel, ThinkingLevel.Inherit), false)).toEqual({
		kind: "none",
	});
	expect(resolvePlanModelTransition(plan, resolved(undefined), false)).toEqual({ kind: "none" });
});

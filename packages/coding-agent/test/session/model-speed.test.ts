import { describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { useSessionHarness } from "../helpers/agent-session-8";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

const opus = getBundledModel("anthropic", "claude-opus-4-5")!;

describe("model speed suffixes on a live session", () => {
	const harness = useSessionHarness();

	it("sets and clears only the active model's family tier, refusing a speed it cannot run", () => {
		const { session } = harness.create();
		session.setServiceTierFamily("openai", "flex");
		expect(session.setModelSpeed("fast")).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "flex", anthropic: "priority" });
		expect(session.setModelSpeed("ultrafast")).toBe(false);
		expect(session.serviceTierByFamily).toEqual({ openai: "flex", anthropic: "priority" });
		expect(session.setModelSpeed("std")).toBe(true);
		expect(session.serviceTierByFamily).toEqual({ openai: "flex" });
	});

	it("applies a switch's speed once the model lands, and refuses it while a subagent is focused", async () => {
		const { session } = harness.create();
		const switched = await new SelectorController(createInteractiveModeContext({ session })).switchSessionModel(
			opus,
			undefined,
			"fast",
		);
		expect(switched).toBe(true);
		expect([session.model?.id, session.serviceTierByFamily]).toEqual(["claude-opus-4-5", { anthropic: "priority" }]);

		const showError = vi.fn();
		const focused = createInteractiveModeContext({ session, focusedAgentId: "Child", showError });
		expect(await new SelectorController(focused).switchSessionModel(opus, undefined, "std")).toBe(false);
		expect(showError).toHaveBeenCalledTimes(1);
		expect(session.serviceTierByFamily).toEqual({ anthropic: "priority" });
	});
});

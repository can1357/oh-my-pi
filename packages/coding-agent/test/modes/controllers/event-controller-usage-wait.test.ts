import { beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { UsageWait } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { workingMessage } from "../../../src/ui/dock/working";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
});

describe("EventController — request held for its quota", () => {
	it("names the quota, its reset and the way on when the view opens an agent that already waits", () => {
		const now = Date.now();
		const ctx = createInteractiveModeContext({ viewSession: { isStreaming: true } });
		const showWorking = vi.spyOn(ctx, "showWorking");
		const controller = new EventController(ctx);

		controller.restoreUsageWait();
		expect(showWorking).not.toHaveBeenCalled();

		const usageWait: UsageWait = {
			provider: "anthropic",
			// Names come from providers and configs: nothing of them may break the row.
			window: "5\tHour\u001b[31m\n",
			remainingPercent: 5,
			depleted: false,
			resetsAt: now + 7_200_000,
			resumesAt: now + 3_600_000,
		};
		Object.assign(ctx.viewSession, { usageWait });
		controller.restoreUsageWait();
		// Nothing is left to release, so the row does not offer it.
		Object.assign(ctx.viewSession, {
			usageWait: { ...usageWait, provider: "my\tproxy\n", remainingPercent: 0, depleted: true },
		});
		controller.restoreUsageWait();

		const rows = showWorking.mock.calls.map(([kind, spec]) => [
			kind,
			workingMessage({ ...spec, interruptKey: "escape" }, now, () => "Esc"),
		]);
		expect(rows).toEqual([
			[
				"usage-wait",
				"Waiting for Anthropic quota (5 Hour, 5% left) or /usage continue · resumes in 1h (Esc to cancel)",
			],
			["usage-wait", "Waiting for my proxy quota (used up) · resumes in 1h (Esc to cancel)"],
		]);
	});
});

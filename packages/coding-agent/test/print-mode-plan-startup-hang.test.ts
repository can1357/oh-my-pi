import { afterEach, expect, it, vi } from "bun:test";
import * as os from "node:os";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createTools } from "@oh-my-pi/pi-coding-agent/tools";
import { captureStdio, mockModelSession } from "./helpers/ucodingagen17";

afterEach(() => vi.restoreAllMocks());

// Regression for #8272: with plan.defaultOnStartup, headless `omp -p` armed plan mode before
// the prompt; a model that keeps trying to finalize a plan (here: `propose the-plan` via bash,
// which never yields the propose dispatch) then hung the turn until the deadline.
it("completes the turn and prints output instead of hanging to the deadline (#8272)", async () => {
	const stdio = captureStdio();
	const settings = { "plan.defaultOnStartup": true, "plan.enabled": true };
	const holder: { session?: AgentSession } = {};
	const model = createMockModel({
		id: "mock-plan",
		handler: () =>
			holder.session?.getPlanModeState()?.enabled
				? { content: [{ type: "toolCall", name: "bash", arguments: { command: "propose the-plan" } }] }
				: { content: ["OK"] },
	});
	const tools = await createTools({
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(settings),
	});
	await using fixture = await mockModelSession(model, { settings, tools });
	const session = fixture.session;
	holder.session = session;

	// A re-armed plan mode loops on `propose the-plan` and this never resolves.
	await runPrintMode(session, { mode: "text", initialMessage: "Reply with exactly: OK" });
	expect(stdio.out()).toContain("OK");
	expect(session.getPlanModeState()).toBeUndefined();
});

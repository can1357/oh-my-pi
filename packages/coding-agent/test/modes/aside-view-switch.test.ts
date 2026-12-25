import { afterEach, beforeAll, expect, it, spyOn } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BtwAsideStage } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { inlineText, nodeText } from "../helpers/btw-ui";
import { nativeShell } from "../helpers/native-shell";
import { renderRows } from "../helpers/mode-terminal";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { createModeHarness } from "../helpers/tcodingagen19";
import { useControllerEnv } from "../helpers/ucodingagen14";

useControllerEnv();
beforeAll(() => initTheme());
afterEach(disposeTestSessions);

it("restores a parked main card after an agent replay fails", async () => {
	const h = await createModeHarness({ startTerminal: true });
	const { mode } = h;
	const { session } = createTestSession();
	spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(session);
	const dock = () => renderRows(() => mode.shell.dock.slot("btwAside").view(), 120).join("\n");
	try {
		const stage = mode.stageBtwAside({ question: "parked", draft: { text: "parked" } })!;
		expect(dock()).toContain("parked");
		spyOn(mode, "renderInitialMessages").mockImplementationOnce(async () => {
			expect(dock()).not.toContain("parked");
			throw new Error("failed replay");
		});
		await expect(mode.focusAgentSession("Worker")).rejects.toThrow("failed replay");
		expect(mode.focusedAgentId).toBeUndefined();
		expect(dock()).toContain("parked");
		stage.cancel();
	} finally {
		await h.dispose();
	}
});

it("keeps main cards suspended while a failed main replay leaves worker rows visible", async () => {
	const h = await createModeHarness({ startTerminal: true });
	const { mode } = h;
	const { session } = createTestSession();
	await session.sessionManager.appendMessage(createAssistantMessage("worker row"));
	const workerVisible = () =>
		mode.shell.transcript.blocks().some(block => nodeText(block.node).includes("worker row"));
	spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(session);
	const dock = () => renderRows(() => mode.shell.dock.slot("btwAside").view(), 120).join("\n");
	try {
		const stage = mode.stageBtwAside({ question: "parked", draft: { text: "parked" } })!;
		expect(dock()).toContain("parked");
		await mode.focusAgentSession("Worker");
		expect(workerVisible()).toBe(true);
		expect(dock()).not.toContain("parked");
		spyOn(mode, "renderInitialMessages").mockImplementationOnce(async () => {
			throw new Error("failed main replay");
		});
		await expect(mode.unfocusSession()).rejects.toThrow("failed main replay");
		expect(mode.focusedAgentId).toBeUndefined();
		expect(workerVisible()).toBe(true);
		expect(dock()).not.toContain("parked");
		await mode.focusAgentSession("Worker");
		await mode.unfocusSession();
		expect(dock()).toContain("parked");
		stage.cancel();
	} finally {
		await h.dispose();
	}
});

for (const native of [false, true]) {
	it(`restores main /btw after an answer finishes offscreen (native=${native})`, async () => {
		const h = await createModeHarness({ startTerminal: !native });
		const { mode } = h;
		const { session } = createTestSession();
		spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(session);
		const finish = Promise.withResolvers<void>();
		const answer = "main answer";
		spyOn(h.session, "runEphemeralTurn").mockImplementation(async () => {
			await finish.promise;
			const assistantMessage = createAssistantMessage(answer);
			return { replyText: answer, assistantMessage, messages: [assistantMessage] };
		});
		const surface = () =>
			native ? renderRows(() => mode.shell.dock.slot("btwAside").view(), 120).join("\n") : inlineText(mode.shell);
		try {
			await using ui = native ? await nativeShell(mode.shell, { features: ["inline"] }) : undefined;
			expect(await mode.handleBtwCommand("main question")).toBe(true);
			expect(surface()).toContain("main question");
			await mode.focusAgentSession("Worker");
			finish.resolve();
			await setImmediate();
			if (ui) expect(JSON.stringify(ui.surface().dock.map(node => ui.tree(node.id)))).not.toContain(answer);
			expect(surface()).toBe("");
			expect(mode.shell.transcript.blocks().some(block => nodeText(block.node).includes(answer))).toBe(false);
			await mode.unfocusSession();
			expect(surface()).toContain(answer);
		} finally {
			finish.resolve();
			await h.dispose();
		}
	});

	for (const hold of [false, true]) {
		it(`scopes staged cards through focus and replay (native=${native}, hold=${hold})`, async () => {
			const h = await createModeHarness({
				startTerminal: !native,
				session: () => ({ settings: Settings.isolated({ "aside.holdLatest": hold, steeringTarget: "aside" }) }),
			});
			const { mode } = h;
			const { session } = createTestSession();
			spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(session);
			const dock = () => renderRows(() => mode.shell.dock.slot("btwAside").view(), 120).join("\n");
			const transcript = () =>
				mode.shell.transcript
					.blocks()
					.map(block => nodeText(block.node))
					.join("\n");
			const question = "only on main";
			const stage = () => mode.stageBtwAside({ question, draft: { text: question } })!;
			try {
				await using ui = native ? await nativeShell(mode.shell, { features: ["inline"] }) : undefined;
				await mode.renderInitialMessages();
				mode.initialChatRendered = true;
				const unpark = spyOn(mode.shell.transcript, "unpark");
				const first = stage();
				expect(hold ? dock() : transcript()).toContain(question);
				await mode.focusAgentSession("Worker");
				if (ui) expect(JSON.stringify(ui.surface().main.map(node => ui.tree(node.id)))).not.toContain(question);
				expect(dock() + transcript()).not.toContain(question);
				expect(mode.handleBtwTabKey()).toBe(false);
				expect(mode.handleBtwFoldKey()).toBe(false);
				first.cancel();
				let staged: BtwAsideStage | undefined;
				const replay = mode.renderInitialMessages.bind(mode);
				const restore = mode.eventController.restorePendingReply.bind(mode.eventController);
				const pending = spyOn(mode.eventController, "restorePendingReply").mockImplementation(target => {
					expect(dock() + transcript()).not.toContain(question);
					restore(target);
				});
				spyOn(mode, "renderInitialMessages").mockImplementation(async options => {
					staged = stage();
					expect(dock() + transcript()).not.toContain(question);
					await replay(options);
					expect(dock() + transcript()).not.toContain(question);
				});
				await mode.unfocusSession();
				expect(unpark).toHaveBeenCalled();
				expect(pending).toHaveBeenCalled();
				expect(hold ? dock() : transcript()).toContain(question);
				staged!.cancel();
				expect(dock() + transcript()).not.toContain(question);
			} finally {
				await h.dispose();
			}
		});
	}
}

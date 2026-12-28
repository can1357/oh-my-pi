import { afterEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import * as bashExecutor from "../src/exec/bash-executor";
import * as pythonExecutor from "../src/eval/py/executor";
import { InputController } from "../src/modes/controllers/input-controller";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { SessionMemory } from "../src/session/session-memory";
import { SessionManager } from "../src/session/session-manager";
import { initTheme } from "../src/ui/theme/service";
import type { ExtensionAPI } from "../src/extensibility/extensions/types";
import { inlineExtensionRunner, useSessionHarness, userMessage } from "./helpers/agent-session-8";
import { createModeTerminal } from "./helpers/mode-terminal";
import { transcriptText } from "./helpers/transcript-text";

function hold() {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	return {
		reached: reached.promise,
		open: () => release.resolve(),
		pass: async () => {
			reached.resolve();
			await release.promise;
		},
	};
}

function result(output: string): bashExecutor.BashResult {
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: 1,
		totalBytes: output.length,
		outputLines: 1,
		outputBytes: output.length,
	};
}

describe("reset display replacement", () => {
	const harness = useSessionHarness();
	const modes: InteractiveMode[] = [];
	afterEach(() => {
		for (const mode of modes.splice(0)) mode.stop();
		resetSettingsForTest();
	});

	async function createMode(collapse = true, on?: (pi: ExtensionAPI) => void) {
		initTheme();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: harness.cwd, overrides: { "display.collapseCompacted": collapse } });
		const manager = SessionManager.create(harness.cwd, `${harness.cwd}/sessions`);
		const runner = on ? await inlineExtensionRunner(harness, manager, on) : undefined;
		const { session } = harness.create({ sessionManager: manager, config: { extensionRunner: runner } });
		const mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		modes.push(mode);
		const message = userMessage("OLD_VISIBLE_MARKER");
		manager.appendMessage(message);
		session.agent.appendMessage(message);
		mode.rebuildChatFromMessages();
		if (runner) await mode.initHooksAndCustomTools();
		return { mode, session, manager, runner };
	}

	for (const collapse of [true, false]) {
		for (const held of ["none", "visible", "hidden"] as const) {
			it(`clears old rows immediately with collapse ${collapse} and ${held} held records`, async () => {
				const { mode, session } = await createMode(collapse);
				const gate = hold();
				vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(gate.pass);
				const clearing = mode.handleResetContextCommand();
				await gate.reached;
				try {
					if (held !== "none")
						await session.sendCustomMessage({
							customType: "reset-note",
							content: "POST_BOUNDARY_MARKER",
							display: held === "visible",
						});
				} finally {
					gate.open();
				}
				await clearing;
				const text = transcriptText(mode.shell);
				expect(text).not.toContain("OLD_VISIBLE_MARKER");
				if (held === "visible") expect(text).toContain("POST_BOUNDARY_MARKER");
				else expect(text).not.toContain("POST_BOUNDARY_MARKER");
				if (!collapse) {
					mode.rebuildChatFromMessages();
					expect(transcriptText(mode.shell)).toContain("OLD_VISIBLE_MARKER");
				}
			});
		}
	}

	for (const route of ["clear", "new", "extension"] as const) {
		for (const kind of ["bash", "python"] as const) {
			it(`keeps live ${kind} output across ${route} display replacement`, async () => {
				const { mode, session, runner } = await createMode(true, route === "extension" ? () => {} : undefined);
				const reset = hold();
				const execution = hold();
				vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
				let chunk: ((text: string) => unknown) | undefined;
				if (kind === "bash")
					vi.spyOn(bashExecutor, "executeBash").mockImplementationOnce(async (_command, options) => {
						chunk = options?.onChunk;
						await execution.pass();
						return result("LIVE_RESULT_MARKER");
					});
				else
					vi.spyOn(pythonExecutor, "executePython").mockImplementationOnce(async (_code, options) => {
						chunk = options?.onChunk;
						await execution.pass();
						return { ...result("LIVE_RESULT_MARKER"), displayOutputs: [], stdinRequested: false };
					});
				const resetting =
					route === "clear"
						? mode.handleResetContextCommand()
						: route === "new"
							? mode.handleNewCommand()
							: runner!.createCommandContext().newSession({
									setup: async manager => {
										manager.appendMessage(userMessage("EXTENSION_SETUP_MARKER"));
									},
								});
				await reset.reached;
				const command =
					kind === "bash" ? mode.handleBashCommand("echo live") : mode.handlePythonCommand("print('live')");
				reset.open();
				await resetting;
				await execution.reached;
				try {
					await chunk?.("LIVE_CHUNK_MARKER\n");
					expect(transcriptText(mode.shell)).toContain("LIVE_CHUNK_MARKER");
					if (route === "extension") expect(transcriptText(mode.shell)).toContain("EXTENSION_SETUP_MARKER");
				} finally {
					execution.open();
				}
				await command;
				const text = transcriptText(mode.shell);
				expect(text.split("LIVE_RESULT_MARKER")).toHaveLength(2);
				expect(
					session.agent.state.messages.filter(message => JSON.stringify(message).includes("LIVE_RESULT_MARKER")),
				).toHaveLength(1);
			});
		}
	}

	for (const route of ["clear", "new", "extension"] as const) {
		for (const collapse of [true, false]) {
			it(`replays a command completed before ${route} replacement once with collapse ${collapse}`, async () => {
				const { mode, session, runner } = await createMode(collapse, route === "extension" ? () => {} : undefined);
				const reset = hold();
				const beforeReplace = hold();
				vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
				vi.spyOn(session, "proposeHeadRefresh").mockImplementationOnce(beforeReplace.pass);
				vi.spyOn(bashExecutor, "executeBash").mockResolvedValueOnce(result("FAST_RESULT_MARKER"));
				const starting =
					route === "clear"
						? mode.handleResetContextCommand()
						: route === "new"
							? mode.handleNewCommand()
							: runner!.createCommandContext().newSession({
									setup: async manager => {
										manager.appendMessage(userMessage("SETUP_BEFORE_REPLACE"));
									},
								});
				await reset.reached;
				const command = mode.handleBashCommand("echo fast");
				reset.open();
				await beforeReplace.reached;
				await command;
				beforeReplace.open();
				await starting;
				const text = transcriptText(mode.shell);
				expect(text).not.toContain("OLD_VISIBLE_MARKER");
				expect(text.split("FAST_RESULT_MARKER")).toHaveLength(2);
				if (route === "extension") expect(text).toContain("SETUP_BEFORE_REPLACE");
			});
		}
	}

	for (const route of ["new", "extension"] as const) {
		it(`replays session_switch hook records after ${route} replacement`, async () => {
			const { mode, session, runner } = await createMode(false, pi => {
				pi.on("session_switch", async () => {
					await session.sendCustomMessage({
						customType: "reset-hook",
						content: "SESSION_SWITCH_HOOK_MARKER",
						display: true,
					});
				});
			});
			if (route === "new") await mode.handleNewCommand();
			else await runner!.createCommandContext().newSession();
			const text = transcriptText(mode.shell);
			expect(text).not.toContain("OLD_VISIBLE_MARKER");
			expect(text.split("SESSION_SWITCH_HOOK_MARKER")).toHaveLength(2);
		});
	}

	it("keeps an outgoing live bash run out of /new's successor display", async () => {
		const { mode, manager } = await createMode();
		await manager.ensureOnDisk();
		const oldFile = manager.getSessionFile()!;
		const outgoing = hold();
		vi.spyOn(bashExecutor, "executeBash")
			.mockImplementationOnce(async () => {
				await outgoing.pass();
				return result("OUTGOING_RESULT_MARKER");
			})
			.mockResolvedValueOnce(result("SUCCESSOR_RESULT_MARKER"));
		const first = mode.handleBashCommand("echo OUTGOING_SOURCE_MARKER");
		await outgoing.reached;
		const reset = hold();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
		const starting = mode.handleNewCommand();
		await reset.reached;
		const second = mode.handleBashCommand("echo successor");
		reset.open();
		await starting;
		const textAtReplacement = transcriptText(mode.shell);
		outgoing.open();
		await Promise.all([first, second]);
		await manager.flush();
		expect(textAtReplacement).not.toContain("OUTGOING_SOURCE_MARKER");
		expect(transcriptText(mode.shell).split("SUCCESSOR_RESULT_MARKER")).toHaveLength(2);
		const old = await SessionManager.open(oldFile);
		try {
			expect(
				old
					.buildSessionContext()
					.messages.filter(message => JSON.stringify(message).includes("OUTGOING_RESULT_MARKER")),
			).toHaveLength(1);
		} finally {
			await old.close();
		}
	});

	it("drops an outgoing deferred pending-dock bash run when /new aborts its turn", async () => {
		const { mode, session } = await createMode();
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		const outgoing = hold();
		vi.spyOn(bashExecutor, "executeBash").mockImplementationOnce(async () => {
			await outgoing.pass();
			return result("OUTGOING_DEFERRED_RESULT");
		});
		const deferred = mode.handleBashCommand("echo OUTGOING_DEFERRED_SOURCE");
		await outgoing.reached;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => false });
		await mode.handleNewCommand();
		const textAtReplacement = transcriptText(mode.shell);
		outgoing.open();
		await deferred;
		expect(textAtReplacement).not.toContain("OUTGOING_DEFERRED_SOURCE");
		expect(transcriptText(mode.shell)).not.toContain("OUTGOING_DEFERRED_SOURCE");
	});

	for (const route of ["clear", "new", "extension"] as const) {
		for (const collapse of [true, false]) {
			it(`does not duplicate a recorded-yet-live bash run across ${route} replacement with collapse ${collapse}`, async () => {
				const { mode, session, runner } = await createMode(collapse, route === "extension" ? () => {} : undefined);
				const reset = hold();
				const recorded = hold();
				const beforeReplace = hold();
				vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
				vi.spyOn(session, "proposeHeadRefresh").mockImplementationOnce(beforeReplace.pass);
				vi.spyOn(bashExecutor, "executeBash").mockResolvedValueOnce(result("RECORDED_LIVE_MARKER"));
				const execute = session.executeBash.bind(session);
				vi.spyOn(session, "executeBash").mockImplementationOnce(async (...args) => {
					const completed = await execute(...args);
					await recorded.pass();
					return completed;
				});
				const starting =
					route === "clear"
						? mode.handleResetContextCommand()
						: route === "new"
							? mode.handleNewCommand()
							: runner!.createCommandContext().newSession();
				await reset.reached;
				const command = mode.handleBashCommand("echo recorded");
				reset.open();
				await beforeReplace.reached;
				await recorded.reached;
				beforeReplace.open();
				await starting;
				const runsAtReplacement = mode.shell.transcript
					.blocks()
					.filter(block => mode.transcriptEntry(block)?.kind === "exec").length;
				recorded.open();
				await command;
				expect(runsAtReplacement).toBe(1);
				expect(transcriptText(mode.shell)).not.toContain("OLD_VISIBLE_MARKER");
				expect(transcriptText(mode.shell).split("RECORDED_LIVE_MARKER")).toHaveLength(2);
			});
		}
	}

	for (const kind of ["bash", "python"] as const) {
		it(`refuses a second ${kind} submission and Esc cancels the waiting first command`, async () => {
			const hooks: string[] = [];
			const { mode, session, manager } = await createMode(true, pi => {
				pi.on("user_bash", () => {
					hooks.push("user_bash");
					return undefined;
				});
				pi.on("user_python", () => {
					hooks.push("user_python");
					return undefined;
				});
			});
			const input = new InputController(mode);
			input.setupEditorSubmitHandler();
			const reset = hold();
			vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(reset.pass);
			const executor =
				kind === "bash"
					? vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(result("UNEXPECTED_START"))
					: vi
							.spyOn(pythonExecutor, "executePython")
							.mockResolvedValue({ ...result("UNEXPECTED_START"), displayOutputs: [], stdinRequested: false });
			const resetting = mode.handleResetContextCommand();
			await reset.reached;
			const command =
				kind === "bash" ? mode.handleBashCommand("echo first") : mode.handlePythonCommand("print('first')");
			const firstRun = kind === "bash" ? mode.bashRun : mode.pythonRun;
			const warning = vi.spyOn(mode, "showWarning");
			const second = mode.composer.onSubmit!(kind === "bash" ? "!echo second" : "$ print('second')", []);
			await Promise.race([second, Promise.resolve()]);
			input.handleInterrupt({ confirmed: true });
			const waitingAfterCancel = kind === "bash" ? session.isBashWaiting : session.isEvalWaiting;
			const cancelCheckpoint = Promise.withResolvers<void>();
			setImmediate(cancelCheckpoint.resolve);
			await cancelCheckpoint.promise;
			const settledWhileHeld = Bun.peek.status(command);
			const slotAfterCancel = kind === "bash" ? mode.bashRun : mode.pythonRun;
			reset.open();
			await command;
			await resetting;
			await second;
			await manager.flush();
			const refused = warning.mock.calls.length;
			expect(refused).toBe(1);
			expect(waitingAfterCancel).toBe(false);
			expect(slotAfterCancel).toBeUndefined();
			expect(settledWhileHeld).toBe("fulfilled");
			expect(firstRun?.status()).toBe("cancelled");
			expect(hooks).toEqual([]);
			expect(executor).not.toHaveBeenCalled();
			expect(
				session.agent.state.messages.filter(m => m.role === "bashExecution" || m.role === "pythonExecution"),
			).toEqual([]);
		});
	}
});

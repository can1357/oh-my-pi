import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as restartSupervisor from "@oh-my-pi/pi-coding-agent/cli/restart-supervisor";
import * as themeService from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { resendProgramResume, resetProgramResumeForTests } from "@oh-my-pi/pi-coding-agent/utils/program-resume";
import { OSC_7577_TOKEN_ENV } from "@oh-my-pi/pi-coding-agent/utils/program-resume-token";
import { disposeProgramStatus, setRunStatus } from "@oh-my-pi/pi-coding-agent/utils/run-status";
import { disposeTerminalTitleState, setSessionTerminalTitle } from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";
import { captureTerminalWrites } from "../helpers/Ucodingagen27";
import { mockWindowsConsoleTitle, type WindowsConsoleTitleMock } from "../terminal-title-test-utils";
const OSC_7501_CLEAR = "\x1b]7501;state=clear\x1b\\";
const OSC_7501_DONE = "\x1b]7501;state=done:app=omp\x1b\\";
const TITLE_CLEAR_AND_POP = "\x1b]0;\x07\x1b[23;2t";
const SPEC_TOKEN = "dummy-token-replace-me";

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let pos = 0;
	while ((pos = haystack.indexOf(needle, pos)) !== -1) {
		count++;
		pos += needle.length;
	}
	return count;
}

function extractOsc7577(text: string): string[] {
	return text.match(/\x1b\]7577;[^\x1b]*\x1b\\/g) ?? [];
}

function decodeOsc7577Argv(seq: string): string[] | undefined {
	const match = /:argv=([^:]+)/.exec(seq);
	if (!match) return undefined;
	return match[1].split(",").map(part => (part.length > 0 ? Buffer.from(part, "base64").toString("utf8") : ""));
}

describe("InteractiveMode.stop() terminal title and OSC teardown", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let settings: Settings;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let stdoutWrites: string[];
	let restoreTerminal: () => void;
	let prevToken: string | undefined;
	let windowsTitleMock: WindowsConsoleTitleMock | undefined;
	const extraSessions: AgentSession[] = [];
	const extraModes: InteractiveMode[] = [];
	const extraTerms: ModeTerminal[] = [];

	function driverOutputSince(offset: number): string {
		return term.memory.output.slice(offset).join("");
	}

	beforeAll(() => {
		themeService.initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		resetProgramResumeForTests();
		prevToken = process.env[OSC_7577_TOKEN_ENV];
		windowsTitleMock = mockWindowsConsoleTitle();
		({ writes: stdoutWrites, restore: restoreTerminal } = captureTerminalWrites());
		tempDir = TempDir.createSync("pi-stop-title-osc-");
		settings = await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { "startup.quiet": true },
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		term = createModeTerminal();
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
	});

	afterEach(async () => {
		try {
			for (const extraMode of extraModes.splice(0)) {
				extraMode.stop();
				await extraMode.shell.stop();
			}
			for (const extraTerm of extraTerms.splice(0)) {
				extraTerm.dispose();
			}
			for (const extraSession of extraSessions.splice(0)) {
				await extraSession.dispose();
			}
			mode?.stop();
			await mode?.shell.stop();
			term?.dispose();
			await session?.dispose();
			authStorage?.close();
			tempDir?.removeSync();
		} finally {
			vi.restoreAllMocks();
			disposeTerminalTitleState();
			disposeProgramStatus();
			resetProgramResumeForTests();
			if (prevToken === undefined) delete process.env[OSC_7577_TOKEN_ENV];
			else process.env[OSC_7577_TOKEN_ENV] = prevToken;
			windowsTitleMock?.restore();
			windowsTitleMock = undefined;
			restoreTerminal();
			resetSettingsForTest();
		}
	});

	it("emits OSC 7501 state=clear and title clear-and-pop once on stop() without #teardown(), and latches late writes off", async () => {
		process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
		await mode.init({ suppressWelcomeIntro: true, startupRun: true });

		const offset1 = term.memory.output.length;
		stdoutWrites.length = 0;
		mode.stop();
		const stopOut = driverOutputSince(offset1);

		expect(countOccurrences(stopOut, OSC_7501_CLEAR)).toBe(1);
		expect(countOccurrences(stopOut, TITLE_CLEAR_AND_POP)).toBe(1);
		expect(extractOsc7577(stopOut).some(w => w.includes(":clear=1:"))).toBe(false);
		expect(stdoutWrites.join("")).toBe("");

		// Calling stop() again and completing terminal hand-back must not re-emit or write to fallback stdout.
		const offset2 = term.memory.output.length;
		stdoutWrites.length = 0;
		mode.stop();
		await mode.shell.stop();
		const secondStopOut = driverOutputSince(offset2);
		expect(countOccurrences(secondStopOut, OSC_7501_CLEAR)).toBe(0);
		expect(countOccurrences(secondStopOut, TITLE_CLEAR_AND_POP)).toBe(0);
		expect(extractOsc7577(secondStopOut)).toEqual([]);
		expect(stdoutWrites.join("")).toBe("");
		// Late writes after stop() must be latched off.
		const offset3 = term.memory.output.length;
		stdoutWrites.length = 0;
		setRunStatus({ state: "working" });
		setSessionTerminalTitle("late", tempDir.path());
		resendProgramResume();
		expect(driverOutputSince(offset3)).toBe("");
		expect(stdoutWrites.join("")).toBe("");
	});

	it("clears OSC 7501 and pops the title on stop() after init() rejects past the title push", async () => {
		vi.spyOn(session.sessionManager, "onSessionNameChanged").mockImplementation(() => {
			throw new Error("startup failed");
		});
		await expect(mode.init({ suppressWelcomeIntro: true, startupRun: true })).rejects.toThrow("startup failed");
		expect(mode.isInitialized).toBe(false);

		const offset = term.memory.output.length;
		mode.stop();
		const out = driverOutputSince(offset);
		expect(countOccurrences(out, OSC_7501_CLEAR)).toBe(1);
		expect(countOccurrences(out, TITLE_CLEAR_AND_POP)).toBe(1);
	});

	it("does not pop title or clear OSC 7501 when an uninitialized non-owner mode calls stop()", async () => {
		await mode.init({ suppressWelcomeIntro: true, startupRun: true });
		setRunStatus({ state: "working" });

		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		const otherSession = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		const otherTerm = createModeTerminal();
		const otherMode = new InteractiveMode(
			otherSession,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			otherTerm.frame,
		);
		extraSessions.push(otherSession);
		extraTerms.push(otherTerm);
		extraModes.push(otherMode);

		const offset = term.memory.output.length;
		stdoutWrites.length = 0;
		otherMode.stop();
		const nonOwnerDriverOut = driverOutputSince(offset);
		const nonOwnerStdoutOut = stdoutWrites.join("");

		expect(nonOwnerDriverOut.includes("\x1b[23;2t")).toBe(false);
		expect(nonOwnerDriverOut.includes(OSC_7501_CLEAR)).toBe(false);
		expect(nonOwnerStdoutOut.includes("\x1b[23;2t")).toBe(false);
		expect(nonOwnerStdoutOut.includes(OSC_7501_CLEAR)).toBe(false);

		const doneOffset = term.memory.output.length;
		stdoutWrites.length = 0;
		setRunStatus({ state: "done" });
		const doneOut = driverOutputSince(doneOffset);
		expect(doneOut).toContain(OSC_7501_DONE);
	});

	it("refreshes OSC 7577 with --restore before latching off on restart(), without clear=1", async () => {
		process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
		await mode.init({ suppressWelcomeIntro: true, startupRun: true });
		await session.sessionManager.ensureOnDisk();

		vi.spyOn(restartSupervisor, "requestSupervisedRestart").mockReturnValue(Promise.resolve());
		vi.spyOn(postmortem, "cleanup").mockResolvedValue();
		vi.spyOn(postmortem, "drainStdout").mockResolvedValue();
		vi.spyOn(postmortem, "quit").mockResolvedValue();

		const offset = term.memory.output.length;
		stdoutWrites.length = 0;
		await mode.restart();
		const out = driverOutputSince(offset);
		expect(stdoutWrites.join("")).toBe("");

		const osc7577Records = extractOsc7577(out);
		const restoreSeq = osc7577Records.find(w => decodeOsc7577Argv(w)?.includes("--restore"));
		expect(restoreSeq).toBeDefined();
		expect(osc7577Records.some(w => w.includes(":clear=1:"))).toBe(false);

		const osc7577Idx = out.indexOf(restoreSeq!);
		const osc7501Idx = out.indexOf(OSC_7501_CLEAR);
		const titlePopIdx = out.indexOf(TITLE_CLEAR_AND_POP);

		expect(osc7501Idx).toBeGreaterThan(osc7577Idx);
		expect(titlePopIdx).toBeGreaterThan(osc7577Idx);
		expect(countOccurrences(out, OSC_7501_CLEAR)).toBe(1);
		expect(countOccurrences(out, TITLE_CLEAR_AND_POP)).toBe(1);
	});

	it("emits OSC 7577 clear=1 with no spurious --restore before it on user shutdown()", async () => {
		process.env[OSC_7577_TOKEN_ENV] = SPEC_TOKEN;
		await mode.init({ suppressWelcomeIntro: true, startupRun: true });
		await session.sessionManager.ensureOnDisk();

		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		vi.spyOn(postmortem, "quit").mockResolvedValue();

		const offset = term.memory.output.length;
		stdoutWrites.length = 0;
		await mode.shutdown({ cancellable: false });
		const out = driverOutputSince(offset);
		expect(stdoutWrites.join("")).toBe("");
		const osc7577Records = extractOsc7577(out);
		const clearSeq = osc7577Records.find(w => w.includes(":clear=1:"));
		expect(clearSeq).toBeDefined();
		expect(osc7577Records.some(w => decodeOsc7577Argv(w)?.includes("--restore") ?? false)).toBe(false);

		const clearIdx = out.indexOf(clearSeq!);
		const osc7501Idx = out.indexOf(OSC_7501_CLEAR);
		const titlePopIdx = out.indexOf(TITLE_CLEAR_AND_POP);

		expect(osc7501Idx).toBeGreaterThan(clearIdx);
		expect(titlePopIdx).toBeGreaterThan(clearIdx);
		expect(countOccurrences(out, OSC_7501_CLEAR)).toBe(1);
		expect(countOccurrences(out, TITLE_CLEAR_AND_POP)).toBe(1);
	});
});

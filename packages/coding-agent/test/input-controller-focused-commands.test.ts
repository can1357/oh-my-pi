/**
 * Focused subagent views run the commands that act on the viewed session: `/btw`
 * asks about the focused transcript, `/copy` picks from it, `/export` writes it,
 * `/jobs` lists its background jobs, `/usage` reports account-wide limits, and the
 * model and thinking controls (`/model`, `/effort`, their keys) and `/retry` act on
 * it. Session reports (`/tools`, `/dump`, `/context`, `/session info`, `/stats`,
 * `/trace`, `/share`, `/dirs`, `/todo`, `/advisor status`, `/memory view`,
 * `/rename`, `/changelog`) run the same TUI handler as the main session, against
 * the viewed session.
 * Host-only, workspace-relocation, main-mode and mutating forms (`/compact`,
 * `/usage reset`, `/jobs kill`, `/session delete`) still require returning to main.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { printRows } from "../src/ui/print-rows";
import { beginSettingsTest, restoreSettingsTestState } from "./helpers/settings-test-state";
import { createInputContext } from "./helpers/tcodingagen16";

function createFocused<V extends object = object, S extends object = object>(
	view: V = {} as V,
	ctx: object = {},
	session: S = {} as S,
) {
	const viewSession = {
		isStreaming: false,
		queuedMessageCount: 0,
		prompt: vi.fn(async () => {}),
		resume: vi.fn(async () => {}),
		abort: vi.fn(async () => {}),
		...view,
	};
	const handlers = {
		handleSessionCommand: vi.fn(async () => {}),
		handleContextCommand: vi.fn(async () => {}),
		handleUsageCommand: vi.fn(async () => {}),
		handleExportCommand: vi.fn(async (_text: string) => {}),
		handleJobsCommand: vi.fn(async (_options: unknown) => {}),
		showResetUsageSelector: vi.fn(async () => {}),
	};
	const t = createInputContext({
		ctx: {
			viewSession,
			focusedAgentId: "Worker",
			collabGuest: false,
			withLocalSubmission: vi.fn(async <T>(_text: string, run: () => Promise<T>) => run()),
			...handlers,
			...ctx,
		},
		session,
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	const submit = async (text: string) => {
		t.editor.setText(text);
		t.editor.submit();
		await controller.waitForSubmissionDispatches();
	};
	const mocks = { ...handlers, handleBtwCommand: t.fn.handleBtwCommand, showModelSelector: t.fn.showModelSelector };
	return { ...t, controller, view: viewSession, mocks, submit };
}

async function submitFocused(text: string) {
	const t = createFocused();
	await t.submit(text);
	return t;
}

afterEach(() => {
	vi.restoreAllMocks();
});

it("names the unset quick-cycle roles and tells the user where to assign them", async () => {
	const t = createInputContext({
		session: { settings: Settings.isolated(), cycleRoleModels: async () => undefined },
	});
	const settingsState = beginSettingsTest();
	try {
		await Settings.init({ inMemory: true });
		await new InputController(t.ctx).cycleRoleModel();
	} finally {
		restoreSettingsTestState(settingsState);
	}
	const message = t.fn.showStatus.mock.calls.at(-1)?.[0];
	expect(message).toContain("smol");
	expect(message).toContain("slow");
	expect(message).not.toContain("default");
	expect(message).toContain("/model");
	expect(message).toContain("Roles");
});

describe("focused subagent view slash commands", () => {
	it("resumes the focused session for . and c", async () => {
		for (const shortcut of [".", "c"]) {
			const t = await submitFocused(shortcut);
			expect(t.view.resume).toHaveBeenCalledTimes(1);
			expect(t.view.prompt).not.toHaveBeenCalled();
			expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain(shortcut);
			expect(t.editor.text()).toBe("");
			expect(t.ctx.withLocalSubmission).not.toHaveBeenCalled();
		}
	});

	it.each([
		["/session", "handleSessionCommand", []],
		["/session info", "handleSessionCommand", []],
		["/context", "handleContextCommand", []],
		["/usage", "handleUsageCommand", []],
		["/jobs", "handleJobsCommand", [{ full: false }]],
		["/jobs full", "handleJobsCommand", [{ full: true }]],
		["/export out.html", "handleExportCommand", ["/export out.html"]],
		["/btw what is it doing?", "handleBtwCommand", ["what is it doing?", undefined]],
		["/models", "showModelSelector", []],
	] as const)("runs %p from the focused view instead of steering the agent", async (text, handler, args) => {
		const t = await submitFocused(text);
		const calls: unknown[] = t.mocks[handler].mock.calls;
		expect(calls).toEqual([args]);
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("retries the focused agent's failed turn with /retry, leaving the main session alone", async () => {
		const t = createFocused({ retry: vi.fn(async () => true) });
		await t.submit("/retry");
		expect(t.view.retry).toHaveBeenCalledTimes(1);
		expect(t.session.retry).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
	});

	it("copies the focused agent's last code block with /copy code", async () => {
		const copy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const codeMessage = (code: string) =>
			({
				role: "assistant",
				content: [{ type: "text", text: `\`\`\`ts\n${code}\n\`\`\`` }],
			}) as unknown as AgentMessage;
		const t = createFocused(
			{ messages: [codeMessage("const worker = 1;")] },
			{},
			{ messages: [codeMessage("const main = 1;")] },
		);
		await t.submit("/copy code");
		expect(copy).toHaveBeenCalledWith("const worker = 1;");
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it("answers a side file command from the focused view, but not one that shadows a main-only builtin", async () => {
		const side = (name: string, content: string) => ({
			name,
			description: "",
			content,
			side: true,
			source: "via OMP User",
		});
		const t = createFocused(
			{},
			{ fileSlashCommands: new Set(["sitrep", "clear"]) },
			{ slashCommands: [side("sitrep", "Report. Focus: $ARGUMENTS"), side("clear", "Side")] },
		);
		await t.submit("/sitrep the migration");
		expect(t.ctx.handleBtwCommand).toHaveBeenCalledWith(
			"Report. Focus: the migration",
			undefined,
			"/sitrep the migration",
		);
		expect(t.editor.text()).toBe("");

		await t.submit("/clear");
		expect(t.ctx.handleBtwCommand).toHaveBeenCalledTimes(1);
		expect(t.ctx.showStatus).toHaveBeenCalledTimes(1);
		expect(t.editor.text()).toBe("/clear");
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it.each([
		"/path/to/file.c:77-120",
		"/path/to/file.c:77-120 — what does this range do?",
		"/path/to/file.c:77-120\n\n```c\nint main(void) { return 0; }\n```",
	])("sends the path-like draft %p to the focused agent as a message, as the main session does", async text => {
		const t = await submitFocused(text);
		expect(t.view.prompt).toHaveBeenCalledTimes(1);
		expect(t.view.prompt).toHaveBeenCalledWith(text, expect.objectContaining({ streamingBehavior: "steer" }));
		expect(t.ctx.showStatus).not.toHaveBeenCalledWith(
			expect.stringContaining("That command runs in the main session"),
			expect.anything(),
		);
		expect(t.editor.text()).toBe("");
	});

	it("keeps an extension command gated to the main session, draft intact", async () => {
		const t = createFocused(
			{},
			{},
			{ extensionRunner: { getCommand: (name: string) => (name === "deploy" ? {} : undefined) } },
		);
		await t.submit("/deploy production");
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("/deploy production");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("That command runs in the main session"),
			expect.anything(),
		);
	});

	it("keeps a custom command gated to the main session, draft intact", async () => {
		const t = createFocused({}, {}, { customCommands: [{ command: { name: "release" } }] });
		await t.submit("/release");
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("/release");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("That command runs in the main session"),
			expect.anything(),
		);
	});

	it("keeps a skill command gated to the main session, draft intact", async () => {
		const t = createFocused(
			{},
			{ skillCommands: new Map([["skill:research", { filePath: "/skills/research/SKILL.md" }]]) },
			{},
		);
		await t.submit("/skill:research the topic");
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("/skill:research the topic");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(
			expect.stringContaining("That command runs in the main session"),
			expect.anything(),
		);
	});

	it.each(["!echo hi", "$ x = 1"])(
		"keeps the local-exec draft %p gated to the main session, draft intact",
		async text => {
			const t = await submitFocused(text);
			expect(t.view.prompt).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe(text);
			expect(t.ctx.showStatus).toHaveBeenCalledWith(
				expect.stringContaining("That command runs in the main session"),
				expect.anything(),
			);
		},
	);

	it("sets the focused agent's thinking level with /effort, leaving the main session alone", async () => {
		const t = createFocused(
			{
				model: {
					provider: "anthropic",
					id: "claude-sonnet",
					reasoning: true,
					thinking: { efforts: ["low", "medium", "high"] },
				},
				getAvailableEffortSelectors: () => ["off", "auto", "low", "medium", "high"],
				setThinkingLevel: vi.fn(),
			},
			{},
			{ setThinkingLevel: vi.fn() },
		);
		await t.submit("/effort high");
		expect(t.view.setThinkingLevel).toHaveBeenCalledWith("high");
		expect(t.session.setThinkingLevel).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it("cycles the focused agent's thinking level and role model, not the main session's", async () => {
		const cycles = () => ({
			cycleThinkingLevel: vi.fn(() => "high"),
			cycleRoleModels: vi.fn(async () => ({ role: "slow" })),
		});
		const main = cycles();
		const t = createFocused(cycles(), { statusLine: { refresh: vi.fn() }, showModelCycleTrack: vi.fn() }, main);
		const settingsState = beginSettingsTest();
		try {
			await Settings.init({ inMemory: true });
			t.controller.cycleThinkingLevel();
			await t.controller.cycleRoleModel("forward");
		} finally {
			restoreSettingsTestState(settingsState);
		}
		expect(t.view.cycleThinkingLevel).toHaveBeenCalledTimes(1);
		expect(t.view.cycleRoleModels).toHaveBeenCalledTimes(1);
		expect(main.cycleThinkingLevel).not.toHaveBeenCalled();
		expect(main.cycleRoleModels).not.toHaveBeenCalled();
	});

	it.each(["/compact", "/usage reset", "/usage reset anthropic/active", "/jobs kill all", "/jobs kill job-1"])(
		"keeps %p gated to the main session, draft intact",
		async text => {
			const t = await submitFocused(text);
			expect(t.editor.text()).toBe(text);
			expect(t.view.prompt).not.toHaveBeenCalled();
			for (const handler of ["showResetUsageSelector", "handleUsageCommand", "handleJobsCommand"] as const)
				expect(t.mocks[handler]).not.toHaveBeenCalled();
			if (text.startsWith("/jobs")) expect(t.ctx.showStatus).toHaveBeenCalled();
		},
	);

	/** A command controller whose context views `worker` while `main` is the main session. */
	function viewing(main: object, worker: object, ctx: object = {}) {
		return new CommandController({
			session: main,
			viewSession: worker,
			commandSession: () => worker,
			...ctx,
		} as unknown as InteractiveModeContext);
	}

	it("reports the focused agent's session in the /session info panel, not the main one", async () => {
		const infoSession = (sessionId: string) => ({
			sessionId,
			localRoot: `/work/${sessionId}`,
			model: undefined,
			settings: Settings.isolated(),
			sessionManager: { getEntries: () => [], getUsageStatistics: () => ({ premiumRequests: 0 }) },
			getSessionStats: () => ({
				sessionId,
				sessionFile: `/sessions/${sessionId}.jsonl`,
				userMessages: 0,
				assistantMessages: 0,
				toolCalls: 0,
				toolResults: 0,
				totalMessages: 0,
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
			}),
			isUltrafastModeEnabled: () => false,
			isFastModeEnabled: () => false,
			isSlowModeEnabled: () => false,
			getEvalPreludes: () => [],
			getPromptCacheStatus: () => undefined,
			getContextUsage: () => undefined,
		});
		const showSessionInfo = vi.fn((_info: string) => {});
		await viewing(infoSession("main-1c2"), infoSession("worker-7f3"), { showSessionInfo }).handleSessionCommand();
		const info = showSessionInfo.mock.calls[0]![0];
		expect(info).toContain("/sessions/worker-7f3.jsonl");
		expect(info).not.toContain("main-1c2");
	});

	it("lists the focused agent's tools with /tools, not the main session's", () => {
		const withTool = (name: string) => ({
			agent: { state: { tools: [{ name, description: `${name} tool` }] } },
			getToolCommandEntries: () => [],
		});
		const controller = viewing(withTool("main_probe"), withTool("worker_probe"));
		const report = vi.spyOn(controller, "showCommandReport").mockImplementation(() => {});
		controller.handleToolsCommand();
		const text = printRows(report.mock.calls[0]![0].body, 120).join("\n");
		expect(text).toContain("worker_probe");
		expect(text).not.toContain("main_probe");
	});

	it("copies the focused agent's transcript with /dump, not the main one's", async () => {
		const copy = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const worker = { formatSessionAsText: () => "focused transcript", dumpLlmRequestToTmpDir: async () => undefined };
		await viewing({ formatSessionAsText: () => "main transcript" }, worker, {
			showStatus: vi.fn(),
			showError: vi.fn(),
		}).handleDumpCommand();
		expect(copy).toHaveBeenCalledWith("focused transcript");
	});

	it("toggles the focused agent's speed mode, leaving the main session alone", async () => {
		const view = {
			settings: {},
			sessionManager: { getCwd: () => "/worker" },
			isFastModeEnabled: () => false,
			isUltrafastModeEnabled: () => false,
			setFastMode: vi.fn(() => true),
			setUltrafastMode: vi.fn(() => true),
		};
		const main = {
			settings: {},
			sessionManager: { getCwd: () => "/main" },
			isFastModeEnabled: () => false,
			isUltrafastModeEnabled: () => false,
			setFastMode: vi.fn(() => true),
			setUltrafastMode: vi.fn(() => true),
		};
		const t = createFocused(view, {}, main);

		await t.submit("/fast");
		expect(view.setFastMode).toHaveBeenCalledWith(true);
		expect(main.setFastMode).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();

		await t.submit("/ultrafast");
		expect(view.setUltrafastMode).toHaveBeenCalledTimes(1);
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("ultrafast");
		expect(t.editor.text()).toBe("pending draft");
		expect(view.setUltrafastMode).toHaveBeenCalledTimes(2);
		expect(view.setUltrafastMode).toHaveBeenCalledWith(true);
		expect(main.setUltrafastMode).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it("filters main-only advisor configure in a focused picker and refuses it at dispatch", async () => {
		const showAdvisorConfigure = vi.fn();
		const t = createFocused({}, { showAdvisorConfigure });
		const commands = buildTuiBuiltinSlashCommands(
			{ ctx: t.ctx },
			(name, arg) => void t.controller.runInlineBuiltin(name, arg),
		);
		const complete = commands.find(cmd => cmd.name === "advisor")!.getInlineArgumentCompletions!;
		expect(complete("")?.map(row => row.value)).toEqual(["on", "off", "status", "dump"]);
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("advisor", "configure");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("return first"), expect.anything());
		expect(showAdvisorConfigure).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("pending draft");
	});

	it("does not bypass guest restrictions through a focused inline action", async () => {
		const view = { setUltrafastMode: vi.fn(() => true) };
		const t = createFocused(view, { collabGuest: { readOnly: true } });
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("ultrafast", "on");
		expect(t.ctx.showStatus).toHaveBeenCalledWith("/ultrafast is host-only during a collab session");
		expect(view.setUltrafastMode).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("pending draft");
	});

	it("leaves an inline main-only menu in the main session, without steering the worker", async () => {
		const showSettingsSelector = vi.fn();
		const t = createFocused({}, { showSettingsSelector });
		t.editor.setText("pending draft");
		await t.controller.runInlineBuiltin("settings");
		expect(t.ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("return first"), expect.anything());
		expect(showSettingsSelector).not.toHaveBeenCalled();
		expect(t.view.prompt).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("pending draft");
	});

	it("keeps /session delete gated to the main session, draft intact", async () => {
		const t = await submitFocused("/session delete");
		expect(t.editor.text()).toBe("/session delete");
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it("exports the viewed (focused) session rather than the main session", async () => {
		const ctx = {
			session: { exportToHtml: vi.fn(async () => "main.html") },
			viewSession: { exportToHtml: vi.fn(async () => "worker.html") },
			showStatus: vi.fn(),
			showError: vi.fn(),
			showWarning: vi.fn(),
		};
		const controller = new CommandController(ctx as unknown as InteractiveModeContext);
		const opened = vi.spyOn(controller, "openInBrowser").mockImplementation(() => {});
		await controller.handleExportCommand("/export");
		expect(ctx.session.exportToHtml).not.toHaveBeenCalled();
		expect(opened).toHaveBeenCalledWith("worker.html");
	});
});

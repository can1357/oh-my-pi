/**
 * Focused subagent views run the commands that act on the viewed session: `/btw`
 * asks about the focused transcript, `/copy` picks from it, `/export` writes it,
 * `/jobs` lists its background jobs, `/usage` reports account-wide limits, `/usage
 * continue` ends a wait for them, and the
 * model and thinking controls (`/model`, `/effort`, their keys) and `/retry` act on
 * it. Session reports (`/tools`, `/dump`, `/context`, `/session info`, `/stats`,
 * `/trace`, `/share`, `/dirs`, `/todo`, `/advisor status`, `/memory view`,
 * `/rename`, `/changelog`) run the same TUI handler as the main session, against
 * the viewed session.
 * Host-only, workspace-relocation, main-mode and mutating forms (`/compact`,
 * `/usage reset`, `/jobs kill`, `/session delete`) still require returning to main.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as shareExport from "@oh-my-pi/pi-coding-agent/export/share";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { TempDir } from "@oh-my-pi/pi-utils";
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

	it("runs /usage continue on the main session, whose settings every agent reads", async () => {
		const releaseUsageReserve = vi.fn(() => []);
		const t = createFocused({}, {}, { releaseUsageReserve });
		await t.submit("/usage continue");
		expect(releaseUsageReserve).toHaveBeenCalledTimes(1);
		expect(t.editor.text()).toBe("");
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

	it.each([
		["/src/widget.c:12-34", "/src/widget.c:12-34"],
		[" /var/tmp/sample.log", "/var/tmp/sample.log"],
	])("forwards non-command slash-prefixed draft %p to the focused agent", async (draft, expected) => {
		const t = await submitFocused(draft);
		expect(t.view.prompt).toHaveBeenCalledWith(expected, expect.objectContaining({ streamingBehavior: "steer" }));
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("forwards non-command slash-prefixed follow-ups to the focused agent", async () => {
		const t = createFocused();
		t.editor.setText("/src/widget.c:12-34");
		await t.controller.handleFollowUp();
		await t.controller.waitForSubmissionDispatches();
		expect(t.view.prompt).toHaveBeenCalledWith(
			"/src/widget.c:12-34",
			expect.objectContaining({ streamingBehavior: "followUp" }),
		);
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
		expect(t.editor.text()).toBe("");
	});

	it("delivers non-command slash-prefixed text to a subagent session without running subagent commands", async () => {
		const tempDir = TempDir.createSync("omp-focused-slash-draft-");
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-token");
		const settings = Settings.isolated({ "compaction.enabled": false, "retry.enabled": false });
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), {
			settings,
			cacheDbPath: tempDir.join("models.db"),
		});
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
		const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-token",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			agentKind: "sub",
		});
		const shareSpy = spyOn(shareExport, "shareSession").mockResolvedValue({
			url: "https://share.example.invalid/s#test",
			method: "server",
			truncated: false,
			sealedBytes: 0,
		});
		try {
			session.subscribe(() => {});
			const t = createInputContext({
				ctx: { viewSession: session, focusedAgentId: "Worker", commandSession: () => session },
			});
			const controller = new InputController(t.ctx);
			controller.setupEditorSubmitHandler();

			const shareDraft = "/share is mounted read-only";
			const toolsDraft = "/tools contains the scripts listed tools";
			t.editor.setText(shareDraft);
			t.editor.submit();
			await controller.waitForSubmissionDispatches();
			await session.waitForIdle();

			t.editor.setText(toolsDraft);
			await controller.handleFollowUp();
			await session.waitForIdle();

			expect(shareSpy).not.toHaveBeenCalled();
			expect(t.ctx.showStatus).not.toHaveBeenCalled();
			expect(t.editor.text()).toBe("");
			const deliveredUserTexts = mock.calls.map(call => {
				const users = call.context.messages.filter(message => message.role === "user");
				const content = users.at(-1)?.content;
				if (content === undefined) return undefined;
				return typeof content === "string"
					? content
					: content
							.filter(part => part.type === "text")
							.map(part => part.text)
							.join("");
			});
			expect(deliveredUserTexts).toEqual([shareDraft, toolsDraft]);
		} finally {
			await session.dispose();
			authStorage.close();
			tempDir.removeSync();
		}
	});

	it.each([
		[
			"/deploy staging",
			{ fileSlashCommands: new Set(["deploy"]) },
			{ slashCommands: [{ name: "deploy", description: "", content: "Deploy", source: "via OMP User" }] },
		],
		["/skill:review src/a.ts", { skillCommands: new Map([["skill:review", { name: "review" }]]) }, {}],
		["/ext run", {}, { extensionRunner: { getCommand: (name: string) => (name === "ext" ? {} : undefined) } }],
		["/custom arg", {}, { customCommands: [{ command: { name: "custom" } }] }],
		["/tpl arg", {}, { promptTemplates: [{ name: "tpl" }] }],
		["!ls", {}, {}],
		["$ 1 + 1", {}, {}],
	] as const)("keeps %p gated to the main session, draft intact", async (text, ctx, session) => {
		const t = createFocused({}, ctx, session);
		await t.submit(text);
		expect(t.editor.text()).toBe(text);
		expect(t.ctx.showStatus).toHaveBeenCalledTimes(1);
		expect(t.view.prompt).not.toHaveBeenCalled();
	});

	it.each([
		["plain extension command", {}, {}],
		[
			"extension command overriding a side file command",
			{ fileSlashCommands: new Set(["ext"]) },
			{
				slashCommands: [{ name: "ext", description: "", content: "Side", side: true, source: "via OMP User" }],
			},
		],
	] as const)(
		"waits for deferred extensions before classifying a focused /ext draft (%s)",
		async (_label, ctx, extraSession) => {
			let pending = true;
			let registered = false;
			const loadDeferredExtensions = vi.fn(async () => {
				await Promise.resolve();
				registered = true;
				pending = false;
			});
			const t = createFocused({}, ctx, {
				...extraSession,
				get hasPendingDeferredExtensions() {
					return pending;
				},
				loadDeferredExtensions,
				extensionRunner: { getCommand: (name: string) => (registered && name === "ext" ? {} : undefined) },
			});
			await t.submit("/ext run");
			expect(loadDeferredExtensions).toHaveBeenCalledTimes(1);
			expect(t.editor.text()).toBe("/ext run");
			expect(t.ctx.showStatus).toHaveBeenCalledTimes(1);
			expect(t.mocks.handleBtwCommand).not.toHaveBeenCalled();
			expect(t.view.prompt).not.toHaveBeenCalled();
		},
	);

	describe("while startup-deferred extensions load", () => {
		function createLoading(ctx: object = {}, session: object = {}) {
			const gate = Promise.withResolvers<void>();
			let waiting = Promise.withResolvers<void>();
			let pending = true;
			const t = createFocused({}, ctx, {
				...session,
				get hasPendingDeferredExtensions() {
					return pending;
				},
				loadDeferredExtensions: () => {
					waiting.resolve();
					return gate.promise;
				},
			});
			/** Resolves once a submission waits for the extensions. */
			const submissionWaits = async () => {
				await waiting.promise;
				waiting = Promise.withResolvers<void>();
			};
			const finishLoading = () => {
				pending = false;
				gate.resolve();
			};
			return { ...t, finishLoading, submissionWaits };
		}

		it("keeps a draft typed after Enter", async () => {
			const t = createLoading();
			const sent = t.submit("/src/widget.c:12");
			await t.submissionWaits();
			t.editor.setText("next draft");
			t.finishLoading();
			await sent;
			expect(t.view.prompt).toHaveBeenCalledTimes(1);
			expect(t.editor.text()).toBe("next draft");
		});

		it("sends a follow-up once when its key is pressed twice", async () => {
			const t = createLoading();
			t.editor.setText("/src/widget.c:12");
			const first = t.controller.handleFollowUp();
			await t.submissionWaits();
			const second = t.controller.handleFollowUp();
			t.finishLoading();
			await Promise.all([first, second]);
			expect(t.view.prompt).toHaveBeenCalledTimes(1);
			expect(t.editor.text()).toBe("");
		});

		it("delivers messages in the order they were sent", async () => {
			const t = createLoading();
			const first = t.submit("/src/widget.c:12");
			await t.submissionWaits();
			const second = t.submit("look at that file");
			await t.submissionWaits();
			t.finishLoading();
			await Promise.all([first, second]);
			expect((t.view.prompt.mock.calls as unknown[][]).map(([text]) => text)).toEqual([
				"/src/widget.c:12",
				"look at that file",
			]);
		});

		it.each([
			["extension", {}, { extensionRunner: { getCommand: (name: string) => (name === "cmd" ? {} : undefined) } }],
			[
				"side file",
				{ fileSlashCommands: new Set(["cmd"]) },
				{
					slashCommands: [{ name: "cmd", description: "", content: "Side", side: true, source: "via OMP User" }],
				},
			],
		] as const)(
			"leaves the new view's draft alone when a refused command (%s) comes back after a switch",
			async (_kind, ctx, session) => {
				const t = createLoading(ctx, session);
				const sent = t.submit("/cmd run");
				await t.submissionWaits();
				Object.assign(t.ctx, { viewSession: { ...t.view }, focusedAgentId: undefined });
				t.editor.setText("main draft");
				t.finishLoading();
				await sent;
				expect(t.editor.text()).toBe("main draft");
				expect(t.mocks.handleBtwCommand).not.toHaveBeenCalled();
				expect(t.view.prompt).not.toHaveBeenCalled();
				expect(t.addToHistory.mock.calls.map(([text]) => text)).toContain("/cmd run");
			},
		);
	});

	it("gives a refused follow-up back once", async () => {
		const t = createFocused();
		t.editor.setText("!ls");
		await t.controller.handleFollowUp();
		expect(t.editor.text()).toBe("!ls");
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

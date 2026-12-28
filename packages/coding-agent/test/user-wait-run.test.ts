/**
 * Contract: every question that opens while a run is open is a wait for the user (`session.userWaits`), whatever opened
 * it and whether or not the run goes on beside it, except the dialogs the user opened himself. Each case opens a dialog
 * on one path of a real session and reads the wait while it is open.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { trackUserWaits } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/user-wait";
import type {
	ExtensionFactory,
	ExtensionOverlayHandle,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { setCfgApprovalHost } from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { MCPCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/mcp-command-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { USER_AWAIT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-awaits";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	__awaitAutoQaRecordPipelineForTests,
	type AutoQaGrievance,
	resolveAutoQaConsent,
	setAutoQaConsentHandler,
} from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createMCPProxyTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import * as openUtil from "@oh-my-pi/pi-coding-agent/utils/open";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { presentFullscreen } from "../src/ui/apps/fullscreen";
import { HookInput } from "../src/ui/overlays/panels/hook-dialogs";
import { initTheme } from "../src/ui/theme/service";
import {
	ENDPOINTS,
	routeFetch,
	TOKEN_URL,
	tokenEndpoint,
	useMcpTestEnv,
	writeEnvServer,
} from "./helpers/halve-mcp-command";
import { pressKey } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { useModeHarness } from "./helpers/tcodingagen19";
import { installInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { instrumentRelay, waitFor } from "./collab/helpers/throttled-host";
import { cleanupCollab, startHost, type TestGuest } from "./helpers/ucodingagen12";

const call = (name: string, args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", name, arguments: args }],
	stopReason: "toolUse",
});
const DONE: MockResponse = { content: ["done"] };
const GRIEVANCE: AutoQaGrievance = {
	tool: "read",
	report: "wrong line",
	source: "builtin",
	model: "m",
	version: "1",
};

/** Records each time `session`'s computer controller is told to let the display sleep. */
function recordDisplayReleases(session: AgentSession) {
	const releases: number[] = [];
	const owner = session.getEvalKernelOwnerId();
	const unregister = registerComputerController(owner, {
		run: async () => {
			throw new Error("not used");
		},
		capabilities: async () => undefined,
		releaseDisplay: turn => releases.push(turn),
		reset: async () => {},
		close: async () => {},
	});
	return { releases, unregister, held: () => computerTurnInFlight(owner) !== undefined };
}

/** An extension that asks the user the first time `event` reaches it. */
const askOnce =
	(event: string): ExtensionFactory =>
	pi => {
		let asked = false;
		pi.on(event as "tool_call", async (_event, ctx) => {
			if (asked) return;
			asked = true;
			await ctx.ui.select("Go on?", ["Yes"]);
		});
	};

describe("a dialog opened while a run is open", () => {
	const kit = new LeanSessionKit("pi-user-wait-run-", { keys: ["openai"] });
	const noPty = Bun.env.PI_NO_PTY;
	beforeAll(() => {
		initTheme();
		registerMockApi();
	});
	afterEach(async () => {
		if (noPty === undefined) delete Bun.env.PI_NO_PTY;
		else Bun.env.PI_NO_PTY = noPty;
		setCfgApprovalHost(null);
		await kit.disposeSessions();
		// A bash call initializes the process-wide settings.
		resetSettingsForTest();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	/** A session in the TUI's mode; `counted` tells whether the run waited for the user shortly after its first dialog opened. */
	async function start(
		options: {
			extension?: ExtensionFactory;
			settings?: Record<string, unknown>;
			model?: MockModel;
			custom?: ExtensionUIContext["custom"];
		} = {},
	) {
		const first = Promise.withResolvers<boolean>();
		const open = async <T>(answer: T): Promise<T> => {
			// The session hears of a prompt only after a hook of its first request opened its dialog.
			await Bun.sleep(20);
			first.resolve(session.userWaits?.since !== undefined);
			return answer;
		};
		const noOp = createNoOpUIContext(() => false);
		const uiContext: ExtensionUIContext = {
			...noOp,
			select: (_title, labels) => {
				const label = labels[0];
				return open(typeof label === "object" ? label.label : label);
			},
			custom: async (factory, customOptions) => {
				await open(undefined);
				return await (options.custom ?? noOp.custom)(factory, customOptions);
			},
		};
		const created = await kit.create({
			settings: Settings.isolated({ "tools.approvalMode": "yolo", ...options.settings }),
			hasUI: true,
			settingsApproval: true,
			toolNames: ["bash", "read", "write"],
			extensions: options.extension ? [options.extension] : [],
			...(options.model && { model: options.model }),
		});
		const session: AgentSession = created.session;
		created.setToolUIContext(uiContext, true);
		await initializeExtensions(session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			mode: "tui",
			uiContext,
		});
		setCfgApprovalHost({
			approve: () => session.waitForUser(() => open("once" as const)),
			applied: () => {},
			persistentSettings: session.settings,
		});
		await Bun.write(kit.dir.join("note.txt"), "blue");
		return { session, counted: first.promise };
	}

	it.each([
		"context",
		"before_provider_request",
		"tool_call",
		"tool_result",
		// The loop goes on beside these handlers.
		"tool_execution_start",
		"turn_end",
	])("counts in a handler of the %s event", async event => {
		const model = createMockModel({
			provider: "openai",
			responses: [
				// As a provider does before it sends.
				async (_context, options) => {
					await options?.onPayload?.({}, model);
					return call("read", { path: "note.txt" });
				},
				async () => {
					await counted;
					return DONE;
				},
			],
		});
		const { session, counted } = await start({ extension: askOnce(event), model });
		await session.prompt("go");
		expect(await counted).toBe(true);
		expect(session.userWaits).toBeUndefined();
	});

	it.each([
		["a tool's approval", call("read", { path: "note.txt" }), { "tools.approval": { read: "prompt" } }],
		["a cfg:// write", call("write", { path: "cfg://advisor/enabled", content: "true" }), {}],
	])("counts for %s", async (_what, step, settings) => {
		const { session, counted } = await start({ settings });
		session.agent.streamFn = createMockModel({ responses: [step, DONE] }).stream;
		await session.prompt("go");
		expect(await counted).toBe(true);
	});

	it("counts the consent to send a tool report for the session that reports, not for another", async () => {
		const main = (await start()).session;
		const { session } = await start({ settings: { "dev.autoqa": true } });
		const waits: boolean[] = [];
		const asked = Promise.withResolvers<void>();
		setAutoQaConsentHandler((_grievance, waitForUser) =>
			waitForUser(async () => {
				waits.push(session.userWaits?.since !== undefined, main.userWaits?.since !== undefined);
				asked.resolve();
				return null;
			}),
		);
		try {
			const mainOpen = Promise.withResolvers<void>();
			main.agent.streamFn = createMockModel({
				responses: [
					async () => {
						mainOpen.resolve();
						await asked.promise;
						return DONE;
					},
				],
			}).stream;
			session.agent.streamFn = createMockModel({
				responses: [
					call("bash", { command: "report_issue 'read: wrong line'" }),
					async () => {
						await asked.promise;
						return DONE;
					},
				],
			}).stream;
			const mainRun = main.prompt("go");
			await mainOpen.promise;
			await session.prompt("go");
			await mainRun;
			await __awaitAutoQaRecordPipelineForTests();
			expect(waits).toEqual([true, false]);
		} finally {
			setAutoQaConsentHandler(null);
		}
	}, 20_000);

	it("counts for a command in the background while the run works on", async () => {
		const { session, counted } = await start();
		session.subscribe(event => {
			// A message of the user's sends the running call to the background.
			if (event.type === "tool_execution_start") setTimeout(() => void session.steer("go on without it"), 100);
		});
		let working = false;
		session.agent.streamFn = createMockModel({
			responses: [
				call("bash", { command: "sleep 1; echo true > cfg://advisor/enabled", timeout: 0 }),
				async () => {
					working = true;
					await counted;
					return DONE;
				},
			],
			handler: DONE,
		}).stream;
		await session.prompt("go");
		expect(await counted).toBe(true);
		expect(working).toBe(true);
	}, 20_000);

	// A shortcut's context is a command context too.
	it.each(["annotations", "select"] as const)("does not count for a command's ctx.%s", async kind => {
		const { session, counted } = await start();
		session.agent.streamFn = createMockModel({
			responses: [
				async () => {
					const ctx = session.extensionRunner!.createCommandContext();
					if (kind === "select") await ctx.ui.select("Pick", ["a"]);
					else await ctx.annotations.open({ source: { kind: "text", text: "a note" } });
					return DONE;
				},
			],
		}).stream;
		await session.prompt("go");
		expect(await counted).toBe(false);
	});

	it("tells other agents it is blocked on the user while an idle agent's command asks", async () => {
		const blocked = () => AgentRegistry.global().awaits.blocksOn("Main", USER_AWAIT_ID, Date.now());
		const seen: boolean[] = [];
		const { session } = await start({
			extension: pi =>
				pi.registerCommand("pick", {
					description: "Pick",
					handler: async (_args, ctx) => {
						const answer = ctx.ui.select("Pick", ["a"]);
						// A message to the agent gets its turn only once the command is done.
						seen.push(blocked());
						await answer;
						seen.push(blocked());
					},
				}),
		});
		await session.prompt("/pick");
		expect(seen).toEqual([true, false]);
	});

	it("counts for a question of the run a command started", async () => {
		const { session, counted } = await start({
			extension: pi => {
				askOnce("tool_call")(pi);
				pi.registerCommand("start", { description: "Start", handler: async () => pi.sendUserMessage("go") });
			},
		});
		session.agent.streamFn = createMockModel({ responses: [call("read", { path: "note.txt" }), DONE] }).stream;
		await session.prompt("/start");
		expect(await counted).toBe(true);
		await session.waitForIdle();
	});

	it("counts for a custom view of a host that does not report what is on screen", async () => {
		const { session, counted } = await start({
			extension: pi => {
				let asked = false;
				pi.on("tool_call", async (_event, ctx) => {
					if (asked) return;
					asked = true;
					await ctx.ui.custom(() => ({ render: () => ["custom view"] }));
				});
			},
			custom: async () => undefined as never,
		});
		session.agent.streamFn = createMockModel({ responses: [call("read", { path: "note.txt" }), DONE] }).stream;
		await session.prompt("go");
		expect(await counted).toBe(true);
		await session.waitForIdle();
		expect(session.userWaits?.since).toBeUndefined();
	});

	it("does not count for a link the user clicked", async () => {
		const { session, counted } = await start({
			settings: { "extensionRenderers.assistantText": true },
			extension: pi => {
				pi.registerLinkScheme("demo");
				pi.on("link_activate", async (_event, ctx) => void (await ctx.ui.select("Open?", ["Yes"])));
			},
		});
		const runner = session.extensionRunner!;
		session.agent.streamFn = createMockModel({
			responses: [
				async () => {
					expect(await runner.emitLinkActivate("demo:1", runner.getUIContext())).toBe(true);
					return DONE;
				},
			],
		}).stream;
		await session.prompt("go");
		expect(await counted).toBe(false);
	});

	it("does not count for a command's interactive terminal", async () => {
		delete Bun.env.PI_NO_PTY;
		await Settings.init({ inMemory: true, cwd: kit.dir.path() });
		const custom = async () => ({
			exitCode: 0,
			cancelled: false,
			timedOut: false,
			output: "built",
			truncated: false,
		});
		const { session, counted } = await start({ custom: custom as ExtensionUIContext["custom"] });
		session.agent.streamFn = createMockModel({
			responses: [call("bash", { command: "make", pty: true }), DONE],
		}).stream;
		await session.prompt("go");
		expect(await counted).toBe(false);
	});
});

describe("a dialog of the app opened while a run is open", () => {
	let mock: MockModel;
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => mock.stream(...args) },
	});

	it.each([
		[
			"the consent to send a tool report",
			true,
			(open: ExtensionUiController["showCollabAwareSelector"]) => {
				vi.spyOn(ExtensionUiController.prototype, "showCollabAwareSelector").mockImplementation(open);
				return resolveAutoQaConsent(undefined, GRIEVANCE, h.session.waitForUser.bind(h.session));
			},
		],
		[
			"the consent to send a subagent's tool report",
			false,
			(open: ExtensionUiController["showCollabAwareSelector"]) => {
				vi.spyOn(ExtensionUiController.prototype, "showCollabAwareSelector").mockImplementation(open);
				return resolveAutoQaConsent(undefined, GRIEVANCE, dialog => dialog(() => {}));
			},
		],
		[
			"a picker of the user's",
			false,
			(open: ExtensionUiController["showCollabAwareSelector"]) => {
				vi.spyOn(ExtensionUiController.prototype, "showHookSelector").mockImplementation(open);
				return h.mode.showHookSelector("Pick", ["a"]);
			},
		],
	] as const)("for %s counts: %s", async (_what, counts, show) => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const counted: boolean[] = [];
		const open: ExtensionUiController["showCollabAwareSelector"] = async (_title, _options, dialogOptions) => {
			dialogOptions?.onScreen?.(true);
			counted.push(h.session.userWaits?.since !== undefined);
			return undefined;
		};
		mock = createMockModel({
			responses: [
				async () => {
					await show(open);
					return DONE;
				},
			],
		});
		await h.session.prompt("go");
		await h.session.waitForIdle();
		expect(counted).toEqual([counts]);
	});
});

describe("the consent to send a subagent's tool report", () => {
	let mock: MockModel;
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => mock.stream(...args) },
	});
	const kit = new LeanSessionKit("pi-consent-child-", { keys: ["openai"] });
	beforeAll(() => registerMockApi());
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterEach(async () => {
		await kit.disposeSessions();
		resetSettingsForTest();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	});
	afterAll(() => kit[Symbol.asyncDispose]());

	const waits = (session: AgentSession) => session.userWaits?.since !== undefined;
	const onScreen = (text: string) => h.term.waitFor(rows => rows.join("\n").includes(text));
	const subagent = (agentId: string, toolNames: string[]) =>
		kit.start({
			agentId,
			taskDepth: 1,
			toolNames,
			settings: Settings.isolated({ "tools.approvalMode": "yolo", "dev.autoqa": true }),
		});

	/** Runs `step` during a run of main's, once `reporter` works on beside the consent its report asks for. */
	async function besideConsent(reporter: AgentSession, step: () => Promise<void>): Promise<void> {
		await h.mode.init({ suppressWelcomeIntro: true });
		let failure: unknown = new Error("the step did not run");
		mock = createMockModel({
			responses: [
				async () => {
					const working = Promise.withResolvers<void>();
					const done = Promise.withResolvers<void>();
					reporter.agent.streamFn = createMockModel({
						responses: [
							call("bash", { command: "report_issue 'read: wrong line'" }),
							async () => {
								working.resolve();
								await done.promise;
								return DONE;
							},
						],
					}).stream;
					const run = reporter.prompt("go");
					try {
						await working.promise;
						await step();
						failure = undefined;
					} catch (error) {
						failure = error;
					} finally {
						done.resolve();
						await run.catch(() => {});
					}
					return DONE;
				},
			],
		});
		await h.session.prompt("go");
		await h.session.waitForIdle();
		if (failure) throw failure;
	}

	it.each(["on screen", "queued"])(
		"lets another agent wait for the subagent's reply while it is %s",
		async state => {
			const reporter = await subagent("Reporter", ["bash"]);
			const asker = await subagent("Asker", ["wait"]);
			await h.mode.init({ suppressWelcomeIntro: true });
			if (state === "queued") void h.mode.showHookSelector("Mine", ["a"]);
			await besideConsent(reporter, async () => {
				await onScreen(state === "queued" ? "Mine" : "wrong line");
				expect(waits(reporter)).toBe(state === "on screen");
				const waiting = Promise.withResolvers<void>();
				asker.subscribe(event => {
					if (event.type === "tool_execution_start") waiting.resolve();
				});
				let result = "";
				asker.agent.streamFn = createMockModel({
					responses: [
						async () => {
							await IrcBus.global().send({ from: "Asker", to: "Reporter", body: "which codeword?" });
							return call("wait", {});
						},
						context => {
							result = JSON.stringify(context.messages);
							return DONE;
						},
					],
				}).stream;
				const asking = asker.prompt("go");
				await waiting.promise;
				// Past the check that ends a wait nobody can answer.
				await Bun.sleep(50);
				await IrcBus.global().send({ from: "Reporter", to: "Asker", body: "codeword heron" });
				await asking;
				expect(result).not.toContain("is waiting on the user");
				expect(result).toContain("codeword heron");
				// The consent was there all along. Reports share one prompt, so the next test needs it answered.
				if (state === "queued") h.term.press("enter");
				await onScreen("wrong line");
				h.term.press("escape");
				await __awaitAutoQaRecordPipelineForTests();
			});
		},
		20_000,
	);

	it.each(["cancels it", "leaves it open and the subagent is disposed"])(
		"lets main's display sleep only while it is on screen, until the user %s",
		async how => {
			const reporter = await subagent("Reporter", ["bash"]);
			await h.mode.init({ suppressWelcomeIntro: true });
			const own = h.mode.showHookSelector("Mine", ["a"]);
			const display = recordDisplayReleases(h.session);
			const blocked = () => AgentRegistry.global().awaits.blocksOn("Reporter", USER_AWAIT_ID, Date.now());
			try {
				await besideConsent(reporter, async () => {
					await onScreen("Mine");
					expect([display.held(), waits(reporter)]).toEqual([true, false]);
					h.term.press("enter");
					await own;
					await onScreen("wrong line");
					expect([display.held(), waits(reporter), waits(h.session)]).toEqual([false, true, false]);
					if (how !== "cancels it") await reporter.dispose();
					h.term.press("escape");
					await __awaitAutoQaRecordPipelineForTests();
					expect([display.held(), waits(reporter), blocked()]).toEqual([true, false, false]);
				});
			} finally {
				display.unregister();
			}
			// One for the question, one for the end of main's turn.
			expect(display.releases).toHaveLength(2);
		},
		20_000,
	);
});

describe("a question whose view leaves the screen before it is answered", () => {
	let mock: MockModel;
	let ui: ExtensionUIContext;
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => mock.stream(...args) },
		session: () => {
			// Its own for each test: a question one leaves unanswered blocks its agent for good.
			registry = new AgentRegistry();
			return { agentId: "Main", agentRegistry: registry };
		},
	});
	let registry: AgentRegistry;
	const VIEW = { render: () => ["custom view"] };

	/** Runs `step` during a run's model call, with the app's own UI as an extension or tool sees it. */
	async function duringRun(step: () => Promise<void>): Promise<void> {
		await h.mode.init({ suppressWelcomeIntro: true });
		ui = trackUserWaits(h.mode.getToolUIContext()!, (dialog, options) => h.session.waitForUser(dialog, options));
		let failure: unknown = new Error("the step did not run");
		mock = createMockModel({
			responses: [
				async () => {
					failure = await step().then(
						() => undefined,
						error => error,
					);
					return DONE;
				},
			],
		});
		await h.session.prompt("go");
		await h.session.waitForIdle();
		if (failure) throw failure;
	}
	const waiting = () => h.session.userWaits?.since !== undefined;
	/** Whether another agent's `wait` for this one's reply ends at once: only the user's answer lets it reply. */
	const blocked = () => registry.awaits.blocksOn("Main", USER_AWAIT_ID, Date.now());
	const onScreen = (text: string) => h.term.waitFor(rows => rows.join("\n").includes(text));
	/** A dialog reports its wait inside the call that changes it or in a microtask after it: the next turn is past both. */
	const reported = () => Bun.sleep(0);

	it.each(["its handle", "the overlay stack"])("ends the wait when %s closes a custom overlay", async closer => {
		await duringRun(async () => {
			let handle: ExtensionOverlayHandle | undefined;
			let finish = (_value: string) => {};
			let result: string | undefined;
			const pending = ui
				.custom<string>(
					(_ui, _theme, _keys, done) => {
						finish = done;
						return VIEW;
					},
					{ overlay: true, onHandle: shown => (handle = shown) },
				)
				.then(value => (result = value));
			await onScreen("custom view");
			expect(waiting()).toBe(true);
			if (closer === "its handle") handle!.close();
			else h.mode.shell.overlays.closeAll();
			await reported();
			expect(handle!.closed).toBe(true);
			expect(waiting()).toBe(false);
			// The promise stays the extension's to settle; its late answer is no wait.
			expect(result).toBeUndefined();
			const waits = h.session.userWaits;
			const changes: unknown[] = [];
			const unsubscribe = h.session.subscribeUserWaits(() => changes.push(h.session.userWaits));
			finish("late");
			expect(await pending).toBe("late");
			await reported();
			unsubscribe();
			expect(changes).toEqual([]);
			expect(h.session.userWaits).toBe(waits);
		});
	});

	/** Shows another view in the composer's place, through the call every picker there makes. */
	const takePlace = async () => {
		const picker = h.mode.showEditorAreaDialog(() =>
			HookInput({ title: "Picker", placeholder: undefined, options: {}, onSubmit: () => {}, onCancel: () => {} }),
		);
		await onScreen("Picker");
		return picker;
	};
	const DIALOGS = [
		["select", "Go on?", () => ui.select("Go on?", ["Yes"])],
		["confirm", "Sure?", () => ui.confirm("Sure?", "Really?")],
		["search", "Find it", () => ui.searchSelect!("Find it", { search: async () => ({ items: [] }) })],
		["input", "Name?", () => ui.input("Name?")],
		["editor", "Text?", () => ui.editor("Text?")],
		["custom view", "custom view", () => ui.custom(() => VIEW)],
	] as const;

	it.each(DIALOGS)(
		"ends the wait of a %s whose place a picker takes, and leaves it unanswered",
		async (_kind, text, ask) => {
			await duringRun(async () => {
				let answered = false;
				const answer = () => void (answered = true);
				void ask().then(answer, answer);
				await onScreen(text);
				expect(waiting()).toBe(true);
				const picker = await takePlace();
				expect(waiting()).toBe(false);
				picker.close();
				await h.term.waitFor(rows => !rows.join("\n").includes("Picker"));
				// The picker is gone, and the dialog does not come back.
				expect(h.mode.editorAreaDialogOpen()).toBe(false);
				expect(waiting()).toBe(false);
				expect(answered).toBe(false);
			});
		},
	);

	it.each(DIALOGS)("ends the wait when the app stops with a %s open", async (_kind, text, ask) => {
		await duringRun(async () => {
			void ask().catch(() => {});
			await onScreen(text);
			expect(waiting()).toBe(true);
			h.mode.stop();
			await reported();
			expect(waiting()).toBe(false);
		});
	});

	it("delivers the late result of a replaced custom view without another wait", async () => {
		await duringRun(async () => {
			let finish = (_value: string) => {};
			const pending = ui.custom<string>((_ui, _theme, _keys, done) => {
				finish = done;
				return VIEW;
			});
			await onScreen("custom view");
			await takePlace();
			const waits = h.session.userWaits;
			finish("late");
			expect(await pending).toBe("late");
			await reported();
			expect(h.session.userWaits).toBe(waits);
		});
	});

	it("waits for a question only from when it shows, not while it queues behind a dialog of the user's", async () => {
		await duringRun(async () => {
			const own = h.mode.showHookSelector("Mine", ["a"]);
			const answer = ui.select("Go on?", ["Yes"]);
			await onScreen("Mine");
			expect(waiting()).toBe(false);
			h.term.press("enter");
			await own;
			await onScreen("Go on?");
			expect(waiting()).toBe(true);
			h.term.press("enter");
			expect(await answer).toBe("Yes");
			await reported();
			expect(waiting()).toBe(false);
		});
	});

	it("never waits for a question that only queues", async () => {
		await duringRun(async () => {
			const changes: string[] = [];
			const stop = h.session.subscribeUserWaits(() => changes.push("wait"));
			void h.mode.showHookSelector("Mine", ["a"]);
			for (const [, , ask] of DIALOGS.slice(0, -1)) void ask();
			void ui.approve!({ compact: "Run it?", full: "Run it?" });
			await onScreen("Mine");
			await reported();
			expect(changes).toEqual([]);
			stop();
		});
	});

	it("tells other agents it is blocked on the user while a question queues, until its answer", async () => {
		await duringRun(async () => {
			const own = h.mode.showHookSelector("Mine", ["a"]);
			await onScreen("Mine");
			// A deadline lets the agent go on without the user.
			const timed = ui.select("Quick?", ["Yes"], { timeout: 60_000 });
			expect(blocked()).toBe(false);
			const answer = ui.select("Go on?", ["Yes"]);
			expect(waiting()).toBe(false);
			expect(blocked()).toBe(true);
			h.term.press("enter");
			await own;
			await onScreen("Quick?");
			h.term.press("enter");
			await timed;
			await onScreen("Go on?");
			expect(blocked()).toBe(true);
			h.term.press("enter");
			expect(await answer).toBe("Yes");
			expect(blocked()).toBe(false);
		});
	});

	it("tells other agents it is blocked on the user after a picker took the question's place", async () => {
		await duringRun(async () => {
			const close = new AbortController();
			const answer = ui.select("Go on?", ["Yes"], { signal: close.signal });
			await onScreen("Go on?");
			await takePlace();
			expect(waiting()).toBe(false);
			expect(blocked()).toBe(true);
			close.abort();
			await answer;
			expect(blocked()).toBe(false);
		});
	});

	it("stops an interrupted run although a listener of its waits throws", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		ui = trackUserWaits(h.mode.getToolUIContext()!, (dialog, options) => h.session.waitForUser(dialog, options));
		mock = createMockModel({
			responses: [
				async () => {
					await ui.select("Go on?", ["Yes"]);
					return DONE;
				},
			],
		});
		const run = h.session.prompt("go").catch(() => {});
		await onScreen("Go on?");
		h.session.subscribeUserWaits(() => {
			throw new Error("broken listener");
		});
		const heard: boolean[] = [];
		h.session.subscribeUserWaits(() => heard.push(waiting()));
		await h.session.abort();
		await run;
		expect(h.session.isStreaming).toBe(false);
		expect(heard).toEqual([false]);
	});

	describe("under a layer that fills the terminal", () => {
		const settings = async () => {
			h.mode.showSettingsSelector();
			await onScreen("Settings");
		};
		const app = async () => {
			const done = Promise.withResolvers<void>();
			void presentFullscreen(h.mode.shell, () => ({
				view: () => jsx("text", { children: "The app" }),
				done: done.promise,
			}));
			await onScreen("The app");
		};
		const closeLayer = async () => {
			h.mode.shell.overlays.top()!.close();
			await reported();
		};

		it.each(DIALOGS)("a %s waits only while Settings does not hide it", async (_kind, text, ask) => {
			await duringRun(async () => {
				void ask().catch(() => {});
				await onScreen(text);
				expect(waiting()).toBe(true);
				await settings();
				expect(h.term.screen().join("\n")).not.toContain(text);
				expect(waiting()).toBe(false);
				await closeLayer();
				await onScreen(text);
				expect(waiting()).toBe(true);
			});
		});

		it("a question Settings hides still blocks the agent for others", async () => {
			await duringRun(async () => {
				void ui.select("Go on?", ["Yes"]);
				await onScreen("Go on?");
				await settings();
				expect(waiting()).toBe(false);
				expect(blocked()).toBe(true);
			});
		});

		it("a question that opened before the run is no wait once Settings over it closes", async () => {
			await h.mode.init({ suppressWelcomeIntro: true });
			ui = trackUserWaits(h.mode.getToolUIContext()!, (dialog, options) => h.session.waitForUser(dialog, options));
			void ui.select("Go on?", ["Yes"]);
			await onScreen("Go on?");
			const seen: boolean[] = [];
			mock = createMockModel({
				responses: [
					async () => {
						seen.push(waiting());
						await settings();
						await closeLayer();
						await onScreen("Go on?");
						seen.push(waiting());
						return DONE;
					},
				],
			});
			await h.session.prompt("go");
			await h.session.waitForIdle();
			expect(seen).toEqual([false, false]);
		});

		it.each([
			["shown", false],
			["hidden", true],
		])("a question %s at an interrupt is no wait once Settings over it closes", async (_state, hidden) => {
			await h.mode.init({ suppressWelcomeIntro: true });
			ui = trackUserWaits(h.mode.getToolUIContext()!, (dialog, options) => h.session.waitForUser(dialog, options));
			const seen: boolean[] = [];
			mock = createMockModel({
				responses: [
					async () => {
						await ui.select("Go on?", ["Yes"]);
						return DONE;
					},
					async () => {
						seen.push(waiting());
						if (!hidden) await settings();
						await closeLayer();
						await onScreen("Go on?");
						seen.push(waiting());
						return DONE;
					},
				],
			});
			const run = h.session.prompt("go").catch(() => {});
			await onScreen("Go on?");
			expect(waiting()).toBe(true);
			if (hidden) await settings();
			await h.session.steer("and this");
			await h.session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
			await run;
			await waitFor(() => seen.length === 2, "the queued prompt never ran");
			await h.session.waitForIdle();
			expect(seen).toEqual([false, false]);
		});

		it.each([
			["Settings", settings],
			["a fullscreen app", app],
		] as const)("a question that opens under %s waits from when that closes", async (_layer, open) => {
			await duringRun(async () => {
				await open();
				void ui.select("Go on?", ["Yes"]);
				void ui.custom(() => VIEW, { overlay: true, fullscreen: true });
				await onScreen("custom view");
				// The view is a layer of its own on top; the question lies under both.
				expect(waiting()).toBe(true);
				await closeLayer();
				expect(waiting()).toBe(false);
				await closeLayer();
				await onScreen("Go on?");
				expect(waiting()).toBe(true);
			});
		});

		it("a question waits on under Settings while a guest who can answer has it", async () => {
			try {
				await duringRun(async () => {
					installInMemoryRelay();
					const room = await startHost(h.mode);
					h.mode.collabHost = room.host;
					const guest = room.join("guest", true);
					await waitFor(() => room.host.participants.length > 1, "the guest never joined");
					void ui.select("Go on?", ["Yes"]);
					await onScreen("Go on?");
					await settings();
					expect(waiting()).toBe(true);
					guest.socket.close();
					await waitFor(() => room.host.participants.length === 1, "the guest never left");
					await reported();
					expect(waiting()).toBe(false);
				});
			} finally {
				await cleanupCollab();
			}
		});
	});

	it("waits on without a gap from one question to the next one queued behind it", async () => {
		await duringRun(async () => {
			const first = ui.select("One?", ["Yes"]);
			const second = ui.select("Two?", ["Yes"]);
			await onScreen("One?");
			const gaps: unknown[] = [];
			const unsubscribe = h.session.subscribeUserWaits(() => {
				if (!waiting()) gaps.push(h.session.userWaits);
			});
			h.term.press("enter");
			expect(await first).toBe("Yes");
			await onScreen("Two?");
			expect(gaps).toEqual([]);
			unsubscribe();
			h.term.press("enter");
			expect(await second).toBe("Yes");
			await reported();
			expect(waiting()).toBe(false);
		});
	});

	it("does not wait for questions stuck behind a replaced dialog", async () => {
		await duringRun(async () => {
			void ui.select("Go on?", ["Yes"]);
			await onScreen("Go on?");
			await takePlace();
			void ui.select("And now?", ["Yes"]);
			void ui.approve!({ compact: "Run it?", full: "Run it?" });
			await reported();
			expect(waiting()).toBe(false);
		});
	});

	it("keeps waiting on an ask that a picker opens beside", async () => {
		await duringRun(async () => {
			const close = new AbortController();
			const answer = ui.askDialog!([{ id: "q", question: "Which?", options: [{ label: "A" }, { label: "B" }] }], {
				signal: close.signal,
			});
			await onScreen("Which?");
			h.mode.showThinkingSelector();
			await onScreen("Thinking Level");
			expect(waiting()).toBe(true);
			expect(h.term.screen().join("\n")).toContain("Which?");
			close.abort();
			expect(await answer).toBeUndefined();
			await reported();
			expect(waiting()).toBe(false);
		});
	});

	describe("with collab guests", () => {
		afterEach(cleanupCollab);

		/** The mode hosts a room; `join` returns once the guest is in it. */
		async function openRoom() {
			const probe = instrumentRelay(installInMemoryRelay(), { throttle: false });
			const room = await startHost(h.mode);
			h.mode.collabHost = room.host;
			const guests = () => room.host.participants.filter(peer => peer.role === "guest").length;
			const join = async (writer: boolean, reportsShown?: true) => {
				const before = guests();
				const guest = room.join("guest", writer, reportsShown);
				await waitFor(() => guests() > before, "the guest never joined");
				return guest;
			};
			return { join, guests, probe, host: room.host };
		}
		/** The guest's newest copy of a question titled `title`, once it has one. */
		async function copyOf(guest: TestGuest, title: string): Promise<number> {
			const find = () =>
				guest.frames.findLast(frame => frame.t === "ui-request" && frame.request.title.includes(title));
			await waitFor(() => find() !== undefined, `the guest never got "${title}"`);
			const frame = find();
			if (frame?.t !== "ui-request") throw new Error("expected a ui-request");
			return frame.request.reqId;
		}
		const ended = (guest: TestGuest, reqId: number) =>
			guest.frames.some(frame => frame.t === "ui-request-end" && frame.reqId === reqId);
		function countGaps(): { gaps: number; stop: () => void } {
			const seen = { gaps: 0, stop: () => {} };
			seen.stop = h.session.subscribeUserWaits(() => {
				if (!waiting()) seen.gaps++;
			});
			return seen;
		}

		it.each([
			["queued", "a guest who can answer", true],
			["queued", "a read-only guest", false],
			["queued", "no guest", false],
			["replaced", "a guest who can answer", true],
			["replaced", "a read-only guest", false],
			["replaced", "no guest", false],
		] as const)("a question %s on the host with %s is a wait: %p", async (hidden, who, waits) => {
			await duringRun(async () => {
				const { join } = await openRoom();
				const guest = who === "no guest" ? undefined : await join(waits);
				if (hidden === "queued") void h.mode.showHookSelector("Mine", ["a"]);
				let answered = false;
				void ui.select("Go on?", ["Yes"]).then(() => (answered = true));
				if (guest && waits) await copyOf(guest, "Go on?");
				await onScreen(hidden === "queued" ? "Mine" : "Go on?");
				if (hidden === "replaced") await takePlace();
				await reported();
				expect(waiting()).toBe(waits);
				expect(answered).toBe(false);
			});
		});

		it.each([
			["editor", signal => ui.editor("Text?", undefined, { signal })],
			["approval", signal => ui.approve!({ compact: "Run it?", full: "Run it?" }, { signal })],
			["ask", signal => ui.askDialog!([{ id: "q", question: "Which?", options: [{ label: "A" }] }], { signal })],
			["form", signal => ui.formDialog!('<form><input type="text" name="n"></form>', { signal })],
			[
				"deck",
				signal =>
					ui.formDialog!('<form><booldeck><card name="d"><p>Keep it?</p></card></booldeck></form>', { signal }),
			],
		] as [string, (signal: AbortSignal) => Promise<unknown>][])(
			"waits on a queued %s while a guest has it, until it is aborted",
			async (_kind, ask) => {
				await duringRun(async () => {
					const guest = await (await openRoom()).join(true);
					void h.mode.showHookSelector("Mine", ["a"]);
					const abort = new AbortController();
					const answer = ask(abort.signal);
					await copyOf(guest, "");
					expect(waiting()).toBe(true);
					abort.abort();
					await answer;
					await reported();
					expect(waiting()).toBe(false);
				});
			},
		);

		it("waits for a guest's question only while the guest says it shows it", async () => {
			await duringRun(async () => {
				const guest = await (await openRoom()).join(true, true);
				const shows = async (reqId: number, shown: boolean) => {
					guest.socket.send({ t: "ui-request-shown", reqId, shown });
					// The host answers an unknown request, so it has read what came before.
					const probe = 1_000_000 + guest.frames.length;
					guest.socket.send({ t: "ui-response", reqId: probe, value: undefined });
					await waitFor(() => ended(guest, probe), "the host never read the guest's report");
				};
				void h.mode.showHookSelector("Mine", ["a"]);
				const options = [{ label: "A" }, { label: "B" }];
				const answer = ui.askDialog!([
					{ id: "one", question: "One?", options },
					{ id: "two", question: "Two?", options },
				]);
				const first = await copyOf(guest, "One?");
				await shows(first, false);
				expect(waiting()).toBe(false);
				await shows(first, true);
				expect(waiting()).toBe(true);
				await shows(first, false);
				expect(waiting()).toBe(false);
				await shows(first, true);
				// The next question of the same dialog goes on with the wait, unless the guest has it queued.
				const seen = countGaps();
				guest.socket.send({ t: "ui-response", reqId: first, value: "A" });
				const second = await copyOf(guest, "Two?");
				expect(waiting()).toBe(true);
				await shows(second, true);
				expect(seen.gaps).toBe(0);
				seen.stop();
				await shows(second, false);
				expect(waiting()).toBe(false);
				guest.socket.send({ t: "ui-response", reqId: second, value: undefined });
				expect(await answer).toBeUndefined();
			});
		});

		it("takes a guest that cannot say so to show only the oldest question it has", async () => {
			await duringRun(async () => {
				const { join, host } = await openRoom();
				const guest = await join(true);
				const abort = new AbortController();
				void host.requestGuestUi({ kind: "select", title: "Earlier", options: ["a"] }, abort.signal);
				void h.mode.showHookSelector("Mine", ["a"]);
				const answer = ui.select("Go on?", ["Yes"]);
				const reqId = await copyOf(guest, "Go on?");
				expect(waiting()).toBe(false);
				abort.abort();
				expect(waiting()).toBe(true);
				guest.socket.send({ t: "ui-response", reqId, value: "Yes" });
				expect(await answer).toBe("Yes");
			});
		});

		it("is one wait while the question shows, leaves the host's screen and the guest answers it", async () => {
			await duringRun(async () => {
				const guest = await (await openRoom()).join(true);
				const own = h.mode.showHookSelector("Mine", ["a"]);
				const answer = ui.select("Go on?", ["Yes"]);
				const reqId = await copyOf(guest, "Go on?");
				const seen = countGaps();
				h.term.press("enter");
				await own;
				await onScreen("Go on?");
				await takePlace();
				expect(waiting()).toBe(true);
				expect(seen.gaps).toBe(0);
				guest.socket.send({ t: "ui-response", reqId, value: "Yes" });
				expect(await answer).toBe("Yes");
				await reported();
				expect(waiting()).toBe(false);
				expect(seen.gaps).toBe(1);
				seen.stop();
			});
		});

		it("waits only while a guest who can answer is there", async () => {
			await duringRun(async () => {
				const { join, guests } = await openRoom();
				void ui.select("Go on?", ["Yes"]);
				await onScreen("Go on?");
				expect(waiting()).toBe(true);
				await takePlace();
				expect(waiting()).toBe(false);
				for (let visit = 0; visit < 2; visit++) {
					const guest = await join(true);
					await copyOf(guest, "Go on?");
					expect(waiting()).toBe(true);
					guest.socket.close();
					await waitFor(() => guests() === 0, "the guest never left");
					await reported();
					expect(waiting()).toBe(false);
				}
			});
		});

		it("takes the guests' copies as gone when the relay starts the room anew, until a guest is back", async () => {
			await duringRun(async () => {
				const { join, probe, host } = await openRoom();
				const first = await join(true);
				void ui.select("Go on?", ["Yes"]);
				await onScreen("Go on?");
				await takePlace();
				expect(waiting()).toBe(true);
				const lost = probe.hostSocket();
				lost.close();
				first.socket.close();
				await waitFor(
					() => probe.hostSocket() !== lost && host.relayConnected,
					"the host never reconnected",
					8_000,
				);
				expect(waiting()).toBe(false);
				await copyOf(await join(true), "Go on?");
				expect(waiting()).toBe(true);
			});
		}, 20_000);

		it("ends the wait of a replaced question, still unanswered, when the room ends", async () => {
			await duringRun(async () => {
				const { join, host } = await openRoom();
				await join(true);
				let answered = false;
				void ui.select("Go on?", ["Yes"]).then(() => (answered = true));
				await onScreen("Go on?");
				await takePlace();
				expect(waiting()).toBe(true);
				await host.stop("over");
				await reported();
				expect(waiting()).toBe(false);
				expect(answered).toBe(false);
			});
		});

		it("leaves no wait after a timeout, nor after the guest's late answer", async () => {
			await duringRun(async () => {
				const guest = await (await openRoom()).join(true);
				const answer = ui.select("Go on?", ["Yes"], { timeout: 50 });
				expect(waiting()).toBe(true);
				const reqId = await copyOf(guest, "Go on?");
				await answer;
				await reported();
				expect(waiting()).toBe(false);
				const waits = h.session.userWaits;
				guest.socket.send({ t: "ui-response", reqId, value: "Yes" });
				// The host closes a question it no longer has: once it did for this later one, it has read both answers.
				const later = reqId + 1_000;
				guest.socket.send({ t: "ui-response", reqId: later, value: undefined });
				await waitFor(() => ended(guest, later), "the host never read the guest's answers");
				expect(h.session.userWaits).toBe(waits);
			});
		});

		it("waits on without a gap between a guest's answers to one ask", async () => {
			await duringRun(async () => {
				const guest = await (await openRoom()).join(true);
				void h.mode.showHookSelector("Mine", ["a"]);
				const options = [{ label: "A" }, { label: "B" }];
				const answer = ui.askDialog!([
					{ id: "one", question: "One?", options },
					{ id: "two", question: "Two?", options },
				]);
				const first = await copyOf(guest, "One?");
				const seen = countGaps();
				guest.socket.send({ t: "ui-response", reqId: first, value: "A" });
				const second = await copyOf(guest, "Two?");
				expect(waiting()).toBe(true);
				expect(seen.gaps).toBe(0);
				seen.stop();
				guest.socket.send({ t: "ui-response", reqId: second, value: undefined });
				expect(await answer).toBeUndefined();
				await reported();
				expect(waiting()).toBe(false);
			});
		});

		it("keeps the wait of a dialog's next question when the guest's copy of the one before ends", async () => {
			await duringRun(async () => {
				const guest = await (await openRoom()).join(true);
				const app = h.mode.getToolUIContext()!;
				const answer = h.session.waitForUser(async onScreen => {
					await app.select("One?", ["Yes"], { onScreen });
					return app.select("Two?", ["Yes"], { onScreen });
				});
				await onScreen("One?");
				const first = await copyOf(guest, "One?");
				h.term.press("enter");
				await onScreen("Two?");
				await waitFor(() => ended(guest, first), "the guest's copy never ended");
				expect(waiting()).toBe(true);
				h.term.press("enter");
				expect(await answer).toBe("Yes");
				await reported();
				expect(waiting()).toBe(false);
			});
		});
	});
});

describe("an MCP server's sign-in while a run is open", () => {
	const CHALLENGE =
		'Bearer error="insufficient_scope", scope="write", resource_metadata="https://mcp.example.com/meta"';
	const realFetch = globalThis.fetch;
	let mock: MockModel;
	let manager: MCPManager;
	/** Whether the run waited for the user at each anonymous connection, the first step of a sign-in. */
	let probed: boolean[] = [];
	let server: Bun.Server<undefined> | undefined;
	useMcpTestEnv();
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => mock.stream(...args) },
		mcpManager: dir => {
			manager = new MCPManager(dir);
			return manager;
		},
	});
	afterEach(async () => {
		await manager.disconnectAll();
		await server?.stop(true);
		await disposeLocalMcpHost();
	});

	const waiting = () => h.session.userWaits?.since !== undefined;
	/** Holds back the answer to an anonymous connection, so a sign-in stays in its discovery. */
	let held: Promise<void> | undefined;

	/** A server that connects anyone and refuses its one tool until the user signs in; `discovery` tells where. */
	async function connect(discovery: boolean) {
		probed = [];
		held = undefined;
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				if (request.method !== "POST") return new Response(null, { status: request.method === "GET" ? 405 : 200 });
				const { id, method } = (await request.json()) as { id?: number; method: string };
				if (id === undefined) return new Response(null, { status: 202 });
				if (method === "tools/call") {
					return new Response("{}", { status: 403, headers: { "WWW-Authenticate": CHALLENGE } });
				}
				if (method === "initialize") {
					probed.push(waiting());
					await held;
				}
				const result =
					method === "initialize"
						? {
								protocolVersion: "2025-03-26",
								capabilities: { tools: {} },
								serverInfo: { name: "s", version: "1" },
							}
						: method === "tools/list"
							? { tools: [{ name: "save", inputSchema: { type: "object" } }] }
							: {};
				return Response.json({ jsonrpc: "2.0", id, result });
			},
		});
		const origin = `http://127.0.0.1:${server.port}`;
		const url = `${origin}/mcp`;
		const metadata = { ...ENDPOINTS, client_id: "app" };
		routeFetch(
			discovery
				? {
						"https://mcp.example.com/meta": {
							resource: url,
							authorization_servers: ["https://auth.example.com"],
						},
						"https://auth.example.com/.well-known/oauth-authorization-server": metadata,
						// Where a sign-in without the tool's challenge looks.
						[`${origin}/.well-known/oauth-authorization-server`]: metadata,
						[TOKEN_URL]: tokenEndpoint([]),
					}
				: {},
			async (input, init) => {
				const target = input instanceof Request ? input.url : String(input);
				return target.startsWith("http://") ? await realFetch(input, init) : new Response(null, { status: 404 });
			},
		);
		// Any free callback port: with a known client the default one, 3000, has no fallback when it is taken.
		await writeEnvServer({ url, oauth: { callbackPort: 0 } });
		await manager.connectServers({ envserver: { type: "http", url } }, {});
		await manager.waitForStartup(0);
		await h.mode.init({ suppressWelcomeIntro: true });
		probed = [];
	}

	/** Runs `step` during a run's model call and tells whether the run still waits for the user after it. */
	async function duringRun(step: () => Promise<unknown>): Promise<boolean> {
		let after = true;
		// The session takes an error of the model call for its own: a failed check in `step` is thrown here instead.
		let failure: unknown = new Error("the step did not run");
		mock = createMockModel({
			responses: [
				async () => {
					failure = await step().then(
						() => undefined,
						error => error,
					);
					after = waiting();
					return DONE;
				},
			],
		});
		await h.session.prompt("go");
		await h.session.waitForIdle();
		if (failure) throw failure;
		return after;
	}

	/** The run's own call of the tool the server refuses. */
	const callTool = async (signal?: AbortSignal) => {
		const [tool] = createMCPProxyTools(manager, "child");
		const context = { waitForUser: (dialog: () => Promise<void>) => h.session.waitForUser(dialog) };
		await tool!.execute!("call", {}, undefined, context as never, signal);
	};

	/** Answers the sign-in page the app opens; `shown` tells whether the run waited for the user while it was open. */
	function answerSignIn(answer: (redirect: URL) => unknown): { shown: boolean[] } {
		const shown: boolean[] = [];
		vi.spyOn(openUtil, "openPath").mockImplementation(target => {
			const page = new URL(target);
			const redirect = new URL(page.searchParams.get("redirect_uri")!);
			redirect.searchParams.set("state", page.searchParams.get("state")!);
			setTimeout(() => {
				shown.push(waiting());
				void answer(redirect);
			}, 20);
		});
		return { shown };
	}
	const finish = (redirect: URL) => {
		redirect.searchParams.set("code", "granted");
		return realFetch(redirect);
	};

	it("is no wait when no sign-in page is found", async () => {
		await connect(false);
		const waits = vi.spyOn(h.session, "waitForUser");
		expect(await duringRun(callTool)).toBe(false);
		expect(probed).toContain(false);
		expect(waits).not.toHaveBeenCalled();
	});

	it.each([
		["finishes it", finish],
		["cancels it", () => pressKey(h.mode.shell, "escape")],
		[
			"refuses it",
			(redirect: URL) => {
				redirect.searchParams.set("error", "access_denied");
				return realFetch(redirect);
			},
		],
	] as const)("is a wait from when it is shown until the user %s", async (_how, answer) => {
		await connect(true);
		const { shown } = answerSignIn(answer);
		expect(await duringRun(callTool)).toBe(false);
		expect(probed[0]).toBe(false);
		expect(shown).toEqual([true]);
	});

	it("is no wait of the next run when its call was interrupted before it is shown", async () => {
		await connect(true);
		const { shown } = answerSignIn(finish);
		const discovery = Promise.withResolvers<void>();
		held = discovery.promise;
		const call = new AbortController();
		await duringRun(async () => {
			const calling = callTool(call.signal);
			await waitFor(() => probed.length > 0, "the sign-in never began");
			call.abort();
			await expect(calling).rejects.toThrow();
		});
		const waits = await duringRun(async () => {
			const display = recordDisplayReleases(h.session);
			try {
				discovery.resolve();
				await waitFor(() => shown.length > 0, "the sign-in was never shown");
				expect(display.releases).toEqual([]);
			} finally {
				display.unregister();
			}
		});
		expect(shown).toEqual([false]);
		expect(waits).toBe(false);
	});

	it("stops being a wait once its call is interrupted, though its page is still open", async () => {
		await connect(true);
		const call = new AbortController();
		let page: URL | undefined;
		const { shown } = answerSignIn(redirect => {
			page = redirect;
			call.abort();
		});
		const waits = await duringRun(async () => {
			await expect(callTool(call.signal)).rejects.toThrow();
			await waitFor(() => !waiting(), "the run still waits for the interrupted call's sign-in");
		});
		expect(shown).toEqual([true]);
		expect(waits).toBe(false);
		await finish(page!);
	});

	describe("that a subagent's tool call needs", () => {
		const kit = new LeanSessionKit("pi-sign-in-child-", { keys: ["openai"] });
		beforeAll(() => registerMockApi());
		afterEach(async () => {
			await kit.disposeSessions();
			AgentRegistry.resetGlobalForTests();
		});
		afterAll(() => kit[Symbol.asyncDispose]());

		/** A subagent whose first model call calls the tool the server refuses. */
		async function subagent(id: string): Promise<AgentSession> {
			const tools = createMCPProxyTools(manager, id);
			const { session } = await kit.create({
				agentId: id,
				taskDepth: 1,
				settings: Settings.isolated({ "tools.approvalMode": "yolo", "compaction.enabled": false }),
				customTools: tools,
				toolNames: tools.map(tool => tool.name),
			});
			session.agent.streamFn = createMockModel({ responses: [call(tools[0]!.name, {}), DONE] }).stream;
			return session;
		}
		const waits = (session: AgentSession) => session.userWaits?.since !== undefined;
		const row = () => {
			const shown = h.mode.hud.status.row.peek();
			return shown?.kind === "working" ? shown.spec.label : undefined;
		};

		it.each([
			["main idle", false],
			["main idle and the subagent in view", true],
		])("pauses the subagent's run, with %s", async (_state, focused) => {
			await connect(true);
			const child = await subagent("W1");
			if (focused) await h.mode.focusAgentSession("W1");
			const seen: unknown[] = [];
			answerSignIn(redirect => {
				seen.push([waits(child), waiting(), row() === "Waiting for you"]);
				return finish(redirect);
			});
			await child.prompt("go");
			await child.waitForIdle();
			expect(seen).toEqual([[true, false, focused]]);
			expect(waits(child)).toBe(false);
		});

		it("pauses each subagent whose call needs the same sign-in, and not main's open run", async () => {
			await connect(true);
			const [first, second] = [await subagent("W1"), await subagent("W2")];
			const seen: unknown[] = [];
			answerSignIn(async redirect => {
				const joined = second.prompt("go");
				await waitFor(() => waits(second), "the second subagent never waited");
				seen.push([waits(first), waits(second), waiting()]);
				await finish(redirect);
				await joined;
			});
			await duringRun(async () => {
				await first.prompt("go");
				await Promise.all([first.waitForIdle(), second.waitForIdle()]);
			});
			expect(seen).toEqual([[true, true, false]]);
			expect([waits(first), waits(second)]).toEqual([false, false]);
		});

		it("does not block a subagent whose call joins the reconnect once the sign-in is finished", async () => {
			await connect(true);
			const [first, second] = [await subagent("W1"), await subagent("W2")];
			answerSignIn(finish);
			// The reconnect goes on after its sign-in for as long as the handler's answer is held back.
			const signedIn = Promise.withResolvers<void>();
			const goOn = Promise.withResolvers<void>();
			const signIn = MCPCommandController.prototype.handleMCPAuthChallenge;
			vi.spyOn(MCPCommandController.prototype, "handleMCPAuthChallenge").mockImplementation(async function (
				this: MCPCommandController,
				...args
			) {
				const config = await signIn.apply(this, args);
				signedIn.resolve();
				await goOn.promise;
				return config;
			});
			const { awaits } = AgentRegistry.global();
			const blocked = new Set<string>();
			const stop = awaits.onChange(() => {
				for (const id of ["W1", "W2"]) if (awaits.blocksOn(id, USER_AWAIT_ID, Date.now())) blocked.add(id);
			});
			const reconnects = vi.spyOn(manager, "reconnectServer");
			try {
				const signingIn = first.prompt("go");
				await signedIn.promise;
				expect(waits(first)).toBe(false);
				const joining = second.prompt("go");
				await waitFor(() => reconnects.mock.calls.length === 2, "the second call never joined the reconnect");
				goOn.resolve();
				await Promise.all([signingIn, joining]);
			} finally {
				goOn.resolve();
				stop();
			}
			expect([...blocked]).toEqual(["W1"]);
		});

		it.each([
			["finishes it", (redirect: URL) => finish(redirect)],
			[
				"cancels it",
				(redirect: URL) => {
					redirect.searchParams.set("error", "access_denied");
					return realFetch(redirect);
				},
			],
			["leaves it open and the subagent is disposed", (_redirect: URL, child: AgentSession) => child.dispose()],
		] as const)("lets main's display sleep, with main's time going on, until the user %s", async (_how, end) => {
			await connect(true);
			const child = await subagent("W1");
			const display = recordDisplayReleases(h.session);
			const seen: unknown[] = [];
			let page: URL | undefined;
			answerSignIn(redirect => {
				page = new URL(redirect);
				seen.push([display.held(), display.releases.length, waiting()]);
				return end(redirect, child);
			});
			try {
				await duringRun(async () => {
					expect(display.held()).toBe(true);
					await child.prompt("go").catch(() => {});
					await waitFor(() => display.held(), "main's turn never held the display again");
				});
			} finally {
				display.unregister();
			}
			expect(seen).toEqual([[false, 1, false]]);
			// The second release is the end of main's turn.
			expect(display.releases).toHaveLength(2);
			expect(display.held()).toBe(false);
			if (child.isDisposed) await finish(page!);
		});

		/** Starts `child`'s call and interrupts it before its sign-in is shown; the returned function lets that show. */
		async function interruptBeforeShown(child: AgentSession): Promise<() => void> {
			const discovery = Promise.withResolvers<void>();
			held = discovery.promise;
			const run = child.prompt("go");
			await waitFor(() => probed.length > 0, "the sign-in never began");
			await child.abort();
			await run.catch(() => {});
			return discovery.resolve;
		}

		it("keeps main's display awake when its call was interrupted before it is shown", async () => {
			await connect(true);
			const child = await subagent("W1");
			const { shown } = answerSignIn(finish);
			const display = recordDisplayReleases(h.session);
			try {
				await duringRun(async () => {
					const show = await interruptBeforeShown(child);
					show();
					await waitFor(() => shown.length > 0, "the sign-in was never shown");
					expect(display.releases).toEqual([]);
					expect(display.held()).toBe(true);
				});
			} finally {
				display.unregister();
			}
		});

		it("lets main's display sleep only once a call that was not interrupted needs the sign-in", async () => {
			await connect(true);
			const [first, second] = [await subagent("W1"), await subagent("W2")];
			let page: URL | undefined;
			answerSignIn(redirect => (page = redirect));
			const display = recordDisplayReleases(h.session);
			try {
				await duringRun(async () => {
					const show = await interruptBeforeShown(first);
					show();
					await waitFor(() => page !== undefined, "the sign-in was never shown");
					expect(display.releases).toEqual([]);
					const joined = second.prompt("go");
					await waitFor(() => waits(second), "the second subagent never waited");
					expect([display.held(), display.releases.length]).toEqual([false, 1]);
					await finish(page!);
					await joined;
					expect(display.held()).toBe(true);
				});
			} finally {
				display.unregister();
			}
		});

		it("lets main's display sleep until the last call that needs the open sign-in is interrupted", async () => {
			await connect(true);
			const [first, second] = [await subagent("W1"), await subagent("W2")];
			let page: URL | undefined;
			answerSignIn(redirect => (page = redirect));
			const display = recordDisplayReleases(h.session);
			try {
				await duringRun(async () => {
					const runs = [first.prompt("go")];
					await waitFor(() => page !== undefined, "the sign-in was never shown");
					runs.push(second.prompt("go"));
					await waitFor(() => waits(second), "the second subagent never waited");
					await first.abort();
					expect([waits(first), waits(second)]).toEqual([false, true]);
					expect([display.held(), display.releases.length]).toEqual([false, 1]);
					await second.abort();
					await waitFor(() => display.held(), "main's turn never held the display again");
					await Promise.allSettled(runs);
					await finish(page!);
				});
			} finally {
				display.unregister();
			}
		});

		it("keeps main's display awake when no sign-in page is found", async () => {
			await connect(false);
			const child = await subagent("W1");
			const display = recordDisplayReleases(h.session);
			try {
				await duringRun(async () => {
					await child.prompt("go");
					expect(display.releases).toEqual([]);
				});
			} finally {
				display.unregister();
			}
		});
	});

	it("is no wait when the user runs /mcp reauth himself", async () => {
		await connect(true);
		const { shown } = answerSignIn(finish);
		expect(await duringRun(() => h.mode.handleMCPCommand("/mcp reauth envserver"))).toBe(false);
		expect(shown).toEqual([false]);
	});
});

it("in Tern, a page hides what lies under it and a settings sheet beside the session does not", async () => {
	await using ui = await nativeShell();
	const seen: boolean[] = [];
	const stop = ui.shell.watchShown(undefined, shown => seen.push(shown));
	const sheet = ui.shell.overlays.show(() => jsx("prefs", { pages: [], page: "" }));
	expect(seen).toEqual([true]);
	const done = Promise.withResolvers<void>();
	const app = presentFullscreen(ui.shell, () => ({
		view: () => jsx("text", { children: "The app" }),
		done: done.promise,
	}));
	expect(seen).toEqual([true, false]);
	done.resolve();
	await app;
	expect(seen).toEqual([true, false, true]);
	stop();
	sheet.close();
});

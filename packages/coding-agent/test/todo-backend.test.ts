/** An extension's todo backend mirrors the main session's todo list: omp commits a change, then hands the backend the whole list. */
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS,
	testSetExtensionHandlerTimeoutMs,
	testSetSessionShutdownHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionFactory,
	ExtensionUIContext,
	TodoBackendChange,
	TodoBackendDefinition,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTodoBackend } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TodoTool, USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createRoot } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import * as themeLoader from "@oh-my-pi/pi-tui/theme/loader";
import * as settingsWindowModule from "../src/ui/overlays/settings/settings";
import type { TodoPhase, TodoToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

/** The settings window `/settings` opens for `session`: what it was given and how it reports changes. */
async function openSettings(session: AgentSession, settings: Settings) {
	spyOn(themeLoader, "listThemes").mockResolvedValue(["dark"]);
	const opened = Promise.withResolvers<{
		context: settingsWindowModule.SettingsContext;
		callbacks: settingsWindowModule.SettingsCallbacks;
	}>();
	spyOn(settingsWindowModule, "SettingsWindow").mockImplementation(props => {
		opened.resolve(props);
		return jsx("prefs", {});
	});
	const ctx = {
		session,
		settings,
		statusLine: createInteractiveModeContext().statusLine,
		shell: {
			focus: () => {},
			native: () => false,
			overlays: {
				show: (factory: () => unknown) => {
					createRoot(factory);
					return { node: jsx("col", {}), closed: false, close: () => {} };
				},
			},
		},
	} as unknown as InteractiveModeContext;
	new SelectorController(ctx).showSettingsSelector();
	const window = await opened.promise;
	/** Pick `value` for setting `path` as the window does: store it, then report the change. */
	return (path: string, value: string): void => {
		window.context.settings.set(path, value);
		window.callbacks.onChange(path, value);
	};
}

interface Tracker {
	calls: Array<{ phases: TodoPhase[]; sessionId: string }>;
	/** Awaited by `replace` after the call is recorded. */
	hold?: Promise<void>;
	/** Resolves once `replace` has recorded its next call. */
	entered(): Promise<void>;
	/** Thrown by `replace` after `hold`. */
	error?: Error;
	/** The changes `apply` was asked about; only a tracker made with `withApply` has one. */
	asked: TodoBackendChange[];
	/** Awaited by `apply` once it is recorded. */
	applyHold?: Promise<void>;
	/** Returned by `apply` as `{ block: true, reason }` after `applyHold`; without it `apply` returns `{ block: false }`. */
	refusal?: string;
	/** Thrown by `apply` after `applyHold`. */
	applyError?: Error;
	extension: ExtensionFactory;
}

function tracker(id = "tracker", withApply = false): Tracker {
	const waiting: Array<() => void> = [];
	const self: Tracker = {
		calls: [],
		asked: [],
		entered() {
			const { promise, resolve } = Promise.withResolvers<void>();
			waiting.push(resolve);
			return promise;
		},
		extension: pi => {
			pi.registerTodoBackend({
				id,
				apply: withApply
					? async change => {
							self.asked.push(change);
							for (const resolve of waiting.splice(0)) resolve();
							await self.applyHold;
							if (self.applyError) throw self.applyError;
							return { block: self.refusal !== undefined, reason: self.refusal };
						}
					: undefined,
				async replace(phases, ctx) {
					self.calls.push({ phases, sessionId: ctx.sessionManager.getSessionId() });
					for (const resolve of waiting.splice(0)) resolve();
					await self.hold;
					if (self.error) throw self.error;
				},
			});
		},
	};
	return self;
}

const list = (...tasks: string[]): TodoPhase[] => [
	{ name: "Work", tasks: tasks.map(content => ({ content, status: "pending" })) },
];
const tasksOf = (backend: Tracker): string[][] =>
	backend.calls.map(call => call.phases.flatMap(phase => phase.tasks.map(task => task.content)));

describe("todo backend", () => {
	let dir: TempDir;
	let sessions: AgentSession[];

	beforeEach(() => {
		dir = TempDir.createSync("omp-todo-backend-");
		sessions = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
		testSetSessionShutdownHandlerTimeoutMs(SESSION_SHUTDOWN_HANDLER_TIMEOUT_MS);
		for (const session of sessions) {
			await session.dispose();
			session.modelRegistry.authStorage.close();
		}
		dir.removeSync();
	});

	/** A session with `todo.backend` set to `backend`; `start: false` leaves `session_start` to the test. */
	async function open(
		extensions: ExtensionFactory[],
		backend?: string,
		options: Partial<CreateAgentSessionOptions> & { start?: boolean } = {},
	): Promise<{ session: AgentSession; errors: string[] }> {
		const { start, ...rest } = options;
		const authStorage = createInMemoryAuthStorage();
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"), {
				cacheDbPath: ":memory:",
			}),
			settings: Settings.isolated(backend === undefined ? {} : { "todo.backend": backend }),
			sessionManager: SessionManager.inMemory(),
			extensions,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read", "todo"],
			...rest,
		});
		sessions.push(session);
		const errors: string[] = [];
		session.extensionRunner?.onError(error => {
			if (error.event.startsWith("todo_backend")) errors.push(error.error);
		});
		if (start !== false) await session.extensionRunner?.emit({ type: "session_start" });
		return { session, errors };
	}

	async function todo(session: AgentSession, params: { op: string; items: string[] }): Promise<void> {
		const tool = session.getToolByName("todo");
		if (!tool) throw new Error("todo tool is not active");
		await tool.execute("call", params);
	}

	const settled = (session: AgentSession) => session.extensionRunner?.todoBackendSettled();

	it("gets the whole list after a todo call, an edit outside the tool and /new", async () => {
		const backend = tracker();
		const { session } = await open([backend.extension], "tracker");
		const firstId = session.sessionManager.getSessionId();

		await todo(session, { op: "init", items: ["a", "b"] });
		const afterTool = session.getTodoPhases();
		await settled(session);
		session.commitTodoPhases(list("c"));
		await settled(session);
		await session.newSession();
		await settled(session);

		expect(backend.calls).toEqual([
			{ phases: afterTool, sessionId: firstId },
			{ phases: list("c"), sessionId: firstId },
			{ phases: [], sessionId: session.sessionManager.getSessionId() },
		]);
		expect(session.sessionManager.getSessionId()).not.toBe(firstId);
	});

	it("reports a list committed outside the todo tool as a live todo_updated event", async () => {
		const { session } = await open([]);
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (event.type === "todo_updated") events.push(event);
		});

		session.commitTodoPhases(list("a"));

		expect(events).toEqual([{ type: "todo_updated", phases: list("a") }]);
	});

	it("is not called while todo.backend is native, in a subagent session, or under another id", async () => {
		const backend = tracker();
		const other = tracker("other");
		const native = await open([backend.extension]);
		const sub = await open([backend.extension], "tracker", { parentTaskPrefix: "0-Task" });
		const selected = await open([backend.extension, other.extension], "other");

		for (const { session } of [native, sub, selected]) {
			session.commitTodoPhases(list("a"));
			await settled(session);
		}

		expect(backend.calls).toEqual([]);
		expect(tasksOf(other)).toEqual([["a"]]);
	});

	it("a failing backend leaves the list committed, reports the error, and gets the list again with the next change", async () => {
		const backend = tracker();
		const { session, errors } = await open([backend.extension], "tracker");

		backend.error = new Error("tracker down");
		await todo(session, { op: "init", items: ["a"] });
		await settled(session);
		expect(session.getTodoPhases().flatMap(phase => phase.tasks.map(task => task.content))).toEqual(["a"]);
		expect(errors).toEqual(["tracker down"]);

		// The same list again: the backend never took it, so it is sent; once taken, it is not repeated.
		backend.error = undefined;
		session.commitTodoPhases(session.getTodoPhases());
		await settled(session);
		session.commitTodoPhases(session.getTodoPhases());
		await settled(session);

		expect(tasksOf(backend)).toEqual([["a"], ["a"]]);
	});

	it("lists that change while a call runs collapse into the newest", async () => {
		const backend = tracker();
		const { session } = await open([backend.extension], "tracker");
		const gate = Promise.withResolvers<void>();
		backend.hold = gate.promise;

		const inFlight = backend.entered();
		session.commitTodoPhases(list("a"));
		await inFlight;
		session.commitTodoPhases(list("b"));
		session.commitTodoPhases(list("c"));
		gate.resolve();
		await settled(session);

		expect(tasksOf(backend)).toEqual([["a"], ["c"]]);
	});

	it("a list still waiting when the session changes is not sent under the new session", async () => {
		const backend = tracker();
		const { session } = await open([backend.extension], "tracker");
		const gate = Promise.withResolvers<void>();
		backend.hold = gate.promise;

		const inFlight = backend.entered();
		session.commitTodoPhases(list("a"));
		await inFlight;
		session.commitTodoPhases(list("b"));
		// The id changes with no list set yet, as in the middle of a session switch.
		await session.sessionManager.newSession();
		gate.resolve();
		await settled(session);

		expect(tasksOf(backend)).toEqual([["a"]]);
	});

	it("a backend that never answers is given up on, and later changes still arrive", async () => {
		const backend = tracker();
		const { session, errors } = await open([backend.extension], "tracker");
		// The handler budget is a real timer inside the runner.
		testSetExtensionHandlerTimeoutMs(30);
		backend.hold = Promise.withResolvers<void>().promise;

		session.commitTodoPhases(list("a"));
		await settled(session);
		backend.hold = undefined;
		session.commitTodoPhases(list("b"));
		await settled(session);

		expect(errors).toEqual([expect.stringContaining("timed out")]);
		expect(tasksOf(backend)).toEqual([["a"], ["b"]]);
	});

	it("an id no extension registers, an empty one included, is reported once until a registered id is selected, and todos keep working", async () => {
		for (const id of ["missing", ""]) {
			const { session, errors } = await open([tracker().extension], id);

			await todo(session, { op: "init", items: ["a"] });
			session.commitTodoPhases(list("b"));
			await settled(session);

			expect(session.getTodoPhases()).toEqual(list("b"));
			expect(errors).toEqual([expect.stringContaining(`"${id}"`)]);

			cfgTodoBackend.override(session.settings, "tracker");
			session.commitTodoPhases(list("c"));
			await settled(session);
			cfgTodoBackend.override(session.settings, id);
			session.commitTodoPhases(list("d"));
			await settled(session);

			expect(errors).toEqual([expect.stringContaining(`"${id}"`), expect.stringContaining(`"${id}"`)]);
		}
	});

	it("a list set before session_start waits for it; an empty one is not sent", async () => {
		const backend = tracker();
		const early = await open([backend.extension], "tracker", { start: false });
		const fresh = await open([backend.extension], "tracker", { start: false });

		early.session.commitTodoPhases(list("a"));
		await settled(early.session);
		expect(backend.calls).toEqual([]);

		await early.session.extensionRunner?.emit({ type: "session_start" });
		await fresh.session.extensionRunner?.emit({ type: "session_start" });
		await settled(early.session);
		await settled(fresh.session);

		expect(tasksOf(backend)).toEqual([["a"]]);
	});

	it("a session opened on a saved list sends it once started; a backend selected later gets the list with the next change", async () => {
		const backend = tracker();
		const saved = SessionManager.inMemory();
		saved.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: list("saved") });
		const resumed = await open([backend.extension], "tracker", { sessionManager: saved });
		const selectedLater = await open([backend.extension]);
		selectedLater.session.commitTodoPhases(list("before"));

		cfgTodoBackend.override(selectedLater.session.settings, "tracker");
		await settled(resumed.session);
		await settled(selectedLater.session);
		const beforeNextChange = tasksOf(backend);
		selectedLater.session.commitTodoPhases(list("before", "after"));
		await settled(selectedLater.session);

		expect(beforeNextChange).toEqual([["saved"]]);
		expect(tasksOf(backend)).toEqual([["saved"], ["before", "after"]]);
	});

	it.each([
		["", undefined],
		[", replacing one a session override selected", "kept"],
	])("a backend the user picks in Settings gets the current list at once%s", async (_label, runtime) => {
		const picked = tracker();
		const kept = tracker("kept");
		// The panel writes the process's global layer and drops a session override above it.
		const settings = await Settings.init({
			inMemory: true,
			overrides: runtime ? { "todo.backend": runtime } : undefined,
		});
		const { session } = await open([picked.extension, kept.extension], undefined, { settings });
		session.commitTodoPhases(list("before"));
		await settled(session);
		const pick = await openSettings(session, settings);
		pick(cfgTodoBackend.id, "tracker");
		await settled(session);

		expect(tasksOf(picked)).toEqual([["before"]]);
		expect(tasksOf(kept)).toEqual(runtime ? [["before"]] : []);
	});

	it.each(["forked", "moved to another file"])("a session %s sends the list again under its new id", async how => {
		const backend = tracker();
		const manager = SessionManager.create(dir.path(), path.join(dir.path(), "sessions"));
		const { session } = await open([backend.extension], "tracker", { sessionManager: manager });
		session.commitTodoPhases(list("a"));
		manager.appendMessage(createAssistantMessage("ok"));
		await manager.flush();
		await settled(session);
		const original = manager.getSessionId();

		if (how === "forked") expect(await session.fork()).toBe(true);
		else {
			// The file no longer reads as this session: the next rewrite moves to a sibling under a new id.
			fs.writeFileSync(manager.getSessionFile()!, "not a session\n");
			await manager.rewriteEntries();
		}
		await settled(session);

		expect(session.sessionManager.getSessionId()).not.toBe(original);
		expect(backend.calls).toEqual([
			{ phases: list("a"), sessionId: original },
			{ phases: list("a"), sessionId: session.sessionManager.getSessionId() },
		]);
	});

	/** Lets a held backend call finish once dispose has begun closing the backend, which nothing else signals to a test. */
	function releaseOnClose(session: AgentSession, release: () => void): void {
		const runner = session.extensionRunner;
		if (!runner) throw new Error("the session has no extension runner");
		const close = runner.closeTodoBackend.bind(runner);
		spyOn(runner, "closeTodoBackend").mockImplementation(() => {
			const closed = close();
			release();
			return closed;
		});
	}

	it.each([false, true])(
		"dispose waits for the calls already queued (switched back to native first: %p); a list committed during shutdown is not sent",
		async toNative => {
			const backend = tracker();
			const order: string[] = [];
			const during: { shutdown?: () => void } = {};
			const shutdown: ExtensionFactory = pi =>
				pi.on("session_shutdown", () => {
					order.push("shutdown");
					during.shutdown?.();
				});
			const { session } = await open([backend.extension, shutdown], "tracker");
			during.shutdown = () => session.commitTodoPhases(list("a", "late"));
			const gate = Promise.withResolvers<void>();
			backend.hold = gate.promise.then(() => void order.push("replace"));
			releaseOnClose(session, gate.resolve);

			const inFlight = backend.entered();
			session.commitTodoPhases(list("a"));
			await inFlight;
			if (toNative) cfgTodoBackend.override(session.settings, "native");
			await session.dispose();
			await settled(session);

			expect(order).toEqual(["replace", "shutdown"]);
			expect(tasksOf(backend)).toEqual([["a"]]);
		},
	);

	it("a backend that never answers holds dispose no longer than the session_shutdown budget, after which omp stops waiting for its call", async () => {
		const backend = tracker();
		const order: string[] = [];
		const { session } = await open(
			[backend.extension, pi => pi.on("session_shutdown", () => void order.push("shutdown"))],
			"tracker",
		);
		// Both budgets are real timers inside the runner; the handler budget stays at its 30 s default.
		testSetSessionShutdownHandlerTimeoutMs(30);
		backend.hold = Promise.withResolvers<void>().promise.then(() => void order.push("replace"));

		const inFlight = backend.entered();
		session.commitTodoPhases(list("a"));
		await inFlight;
		await session.dispose();
		// A call omp still raced against the handler budget would keep a host's process alive for
		// the rest of those 30 s.
		const left = await Promise.race([
			session.extensionRunner?.todoBackendSettled().then(() => "no call"),
			// Not a wait: a task queued behind the microtasks of a call chain that has settled.
			Bun.sleep(0).then(() => "a running call"),
		]);

		expect(order).toEqual(["shutdown"]);
		expect(left).toBe("no call");
	});

	it("refuses invalid registrations, and a second registration replaces the extension's first", async () => {
		const refused: string[] = [];
		const called: string[] = [];
		const attempt = (name: string, register: () => void) => {
			try {
				register();
			} catch {
				refused.push(name);
			}
		};
		const { session } = await open(
			[
				pi => {
					attempt("blank label", () => pi.registerTodoBackend({ id: "a", label: "\x1b[0m ", replace() {} }));
					attempt("blank description", () => pi.registerTodoBackend({ id: "b", description: " ", replace() {} }));
					// @ts-expect-error a JavaScript extension can pass anything
					attempt("label not text", () => pi.registerTodoBackend({ id: "c", label: 42, replace() {} }));
					attempt("native", () => pi.registerTodoBackend({ id: "native", replace() {} }));
					attempt("two words", () => pi.registerTodoBackend({ id: "two words", replace() {} }));
					// @ts-expect-error a JavaScript extension can pass anything
					attempt("no replace", () => pi.registerTodoBackend({ id: "no-replace" }));
					// @ts-expect-error a JavaScript extension can pass anything
					attempt("apply", () => pi.registerTodoBackend({ id: "bad-apply", replace() {}, apply: "yes" }));
					pi.registerTodoBackend({ id: "twice", replace: () => void called.push("first") });
					pi.registerTodoBackend({ id: "twice", replace: () => void called.push("second") });
				},
			],
			"twice",
		);

		session.commitTodoPhases(list("a"));
		await settled(session);

		expect(refused).toEqual([
			"blank label",
			"blank description",
			"label not text",
			"native",
			"two words",
			"no replace",
			"apply",
		]);
		expect([...(session.extensionRunner?.getTodoBackends().keys() ?? [])]).toEqual(["twice"]);
		expect(called).toEqual(["second"]);
	});

	it("an id two extensions registered goes to the first; with that one disabled the next takes it over and gets the list, and with neither it is reported as unregistered", async () => {
		const first = tracker();
		const second = tracker();
		const { session, errors } = await open([first.extension, second.extension], "tracker");

		session.commitTodoPhases(list("a"));
		await settled(session);
		const holder = session.extensionRunner?.getTodoBackends().get("tracker")?.extension;
		session.extensionRunner?.setSuspendedExtensions(extension => extension === holder);
		session.commitTodoPhases(list("a"));
		await settled(session);
		session.extensionRunner?.setSuspendedExtensions(() => true);
		session.commitTodoPhases(list("a", "b"));
		await settled(session);

		expect(tasksOf(first)).toEqual([["a"]]);
		expect(tasksOf(second)).toEqual([["a"]]);
		expect(errors).toEqual([
			expect.stringContaining('todo backend "tracker" is ignored'),
			expect.stringContaining('No enabled extension registers the todo backend "tracker"'),
		]);
	});

	it("a backend selected by a settings change that also enables its extension is not reported as unregistered, and gets the list with the next change", async () => {
		const backend = tracker();
		const { session, errors } = await open([backend.extension]);
		session.commitTodoPhases(list("a"));
		session.extensionRunner?.setSuspendedExtensions(() => true);

		// What a config reload or a move to another project does: the setting lands before the extension.
		// An approved `cfg://` write can too, and it also runs the settings panel's hook.
		cfgTodoBackend.set(session.settings, "tracker");
		const panel = new SelectorController({
			session,
			settings: session.settings,
		} as unknown as InteractiveModeContext);
		panel.handleSettingChange(cfgTodoBackend.id, "tracker");
		await settled(session);
		session.extensionRunner?.setSuspendedExtensions(() => false);
		await settled(session);
		const beforeNextChange = tasksOf(backend);
		session.commitTodoPhases(list("a", "b"));
		await settled(session);

		expect(errors).toEqual([]);
		expect(beforeNextChange).toEqual([]);
		expect(tasksOf(backend)).toEqual([["a", "b"]]);
	});

	it("two extensions that register one shared backend object are still two holders: on takeover the next one gets the list", async () => {
		const taken: TodoPhase[][] = [];
		const shared: TodoBackendDefinition = { id: "tracker", replace: phases => void taken.push(phases) };
		const register: ExtensionFactory = pi => pi.registerTodoBackend(shared);
		const { session } = await open([register, register], "tracker");

		session.commitTodoPhases(list("a"));
		await settled(session);
		const holder = session.extensionRunner?.getTodoBackends().get("tracker")?.extension;
		session.extensionRunner?.setSuspendedExtensions(extension => extension === holder);
		session.commitTodoPhases(list("a"));
		await settled(session);

		expect(taken).toEqual([list("a"), list("a")]);
	});

	it("a backend its extension registers again while the session runs gets the list at the next commit, changed or not", async () => {
		const called: string[] = [];
		let again = () => {};
		const { session } = await open(
			[
				pi => {
					pi.registerTodoBackend({ id: "tracker", replace: () => void called.push("first") });
					again = () => pi.registerTodoBackend({ id: "tracker", replace: () => void called.push("second") });
				},
			],
			"tracker",
		);

		session.commitTodoPhases(list("a"));
		await settled(session);
		again();
		session.commitTodoPhases(list("a"));
		await settled(session);

		expect(called).toEqual(["first", "second"]);
	});

	describe("apply", () => {
		const contents = (session: AgentSession): string[] =>
			session.getTodoPhases().flatMap(phase => phase.tasks.map(task => task.content));
		const textOf = (result: AgentToolResult<TodoToolDetails>): string =>
			result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
		const call = (
			session: AgentSession,
			params: { op: string; items: string[]; phase?: string },
			signal?: AbortSignal,
			context?: AgentToolContext,
		): Promise<AgentToolResult<TodoToolDetails>> => {
			const tool = session.getToolByName("todo");
			if (!tool) throw new Error("todo tool is not active");
			return tool.execute("call", params, signal, undefined, context);
		};
		/** The todo tool without the wrappers the registered one sits behind. */
		const bareTodo = (session: AgentSession): TodoTool =>
			new TodoTool({
				cwd: dir.path(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: session.settings,
				getTodoPhases: () => session.getTodoPhases(),
				setTodoPhases: phases => session.setTodoPhases(phases),
				applyTodoChange: (change, commit, signal) => session.applyTodoChange(change, commit, signal),
			});

		it("an accepted change commits, and the backend then gets one replace of the committed list, even an unchanged one", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");

			const result = await call(session, { op: "init", items: ["a"] });
			await settled(session);
			// The same list again: `apply` may have written something else, so it goes out too.
			await call(session, { op: "init", items: ["a"] });
			await settled(session);

			expect(result.isError).not.toBe(true);
			expect(backend.asked[0]).toEqual({ op: "init", previous: [], next: session.getTodoPhases() });
			expect(contents(session)).toEqual(["a"]);
			expect(backend.calls.map(entry => entry.phases)).toEqual([session.getTodoPhases(), session.getTodoPhases()]);
		});

		it("a refusal fails the call on one clean line, keeps the list, is no extension error, and resends the list once", async () => {
			const backend = tracker("tracker", true);
			const { session, errors } = await open([backend.extension], "tracker");
			await call(session, { op: "init", items: ["a"] });
			await settled(session);

			backend.refusal = "a needs\nevidence\x1b[2J";
			const gate = Promise.withResolvers<void>();
			backend.applyHold = gate.promise;
			const asked = backend.entered();
			const pending = call(session, { op: "init", items: ["b"] });
			await asked;
			// The resend runs outside the replace queue, once the refusal has settled.
			const resent = backend.entered();
			gate.resolve();
			const result = await pending;
			await resent;
			// That resend took the mark with it: the same list after it is skipped as usual.
			session.commitTodoPhases(session.getTodoPhases());
			await settled(session);

			expect(result.isError).toBe(true);
			expect(result.details?.uncommitted).toBe("refused");
			expect(textOf(result)).toContain('Todo backend "tracker" did not accept this change: a needs evidence');
			// The current list follows the reason, so the model sees what is still saved.
			expect(textOf(result).split("a needs evidence")[1]).toContain("- a [");
			expect(textOf(result)).not.toContain("\x1b");
			expect(contents(session)).toEqual(["a"]);
			expect(errors).toEqual([]);
			expect(tasksOf(backend)).toEqual([["a"], ["a"]]);
		});

		it("a refusal whose reason is not text still fails the call and says no reason was given", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			backend.refusal = JSON.parse("42"); // what a JS backend can return

			const result = await call(session, { op: "init", items: ["a"] });
			await settled(session);

			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("no reason given");
			expect(contents(session)).toEqual([]);
		});

		it.each([
			["times out", "did not answer"],
			["answers after the timeout", "did not answer"],
			["finds the list changed", "list changed"],
			["finds the session changed", "session changed"],
			["is aborted", "aborted"],
			["throws", "failed: boom"],
		])("a change whose backend %s fails the call and sends one full replace", async (scenario, cause) => {
			const backend = tracker("tracker", true);
			const { session, errors } = await open([backend.extension], "tracker");
			const gate = Promise.withResolvers<void>();
			let sentBeforeAnswer = -1;
			backend.applyHold = gate.promise.then(() => {
				sentBeforeAnswer = backend.calls.length;
			});
			const abort = new AbortController();
			const late = scenario === "answers after the timeout";
			// The handler budget is a real timer inside the runner.
			testSetExtensionHandlerTimeoutMs(late || scenario === "times out" ? 200 : 5_000);

			const asked = backend.entered();
			if (scenario === "throws") backend.applyError = new TypeError("boom");
			const result = call(session, { op: "init", items: ["a"] }, abort.signal);
			await asked;
			if (scenario === "finds the list changed") session.commitTodoPhases(list("x"));
			if (scenario === "finds the session changed") await session.newSession();
			if (scenario === "is aborted") abort.abort();
			await settled(session);
			const before = backend.calls.length;
			// The resend waits outside the queue, so `settled` does not cover it.
			const resent = backend.entered();
			const answersMeanwhile = !late && scenario !== "times out";
			if (answersMeanwhile) gate.resolve();
			const outcome = await result.catch(() => undefined);
			// A backend that times out never answers, so its resend goes out on exit; a late one answers after omp gave up.
			if (scenario === "times out") await session.dispose();
			if (late) {
				// Real time on purpose: the rows share a real 200 ms handler timeout; a resend capped at it would fire
				// 200 ms after the call fails, so sleep past that.
				await Bun.sleep(300);
				gate.resolve();
			}
			await resent;
			await settled(session);

			// The replace lands after the late write, not before it.
			if (scenario !== "times out") expect(sentBeforeAnswer).toBe(before);
			if (!outcome) throw new Error("the call threw instead of returning a result");
			expect(outcome.isError).toBe(true);
			expect(textOf(outcome)).toContain("nothing was saved");
			expect(textOf(outcome)).toContain(cause);
			expect(contents(session)).toEqual(scenario === "finds the list changed" ? ["x"] : []);
			expect(backend.calls.length - before).toBe(1);
			expect(backend.calls.at(-1)?.phases).toEqual(session.getTodoPhases());
			expect(errors.length).toBe(["times out", "answers after the timeout", "throws"].includes(scenario) ? 1 : 0);
		});

		it("native and a backend without apply commit before the call's first await", async () => {
			const plain = tracker();
			for (const [extensions, backend] of [
				[[plain.extension], "tracker"],
				[[], undefined],
			] as const) {
				const { session } = await open([...extensions], backend);
				// The registered tool sits behind wrappers that defer its first step.
				const result = bareTodo(session).execute("call", { op: "init", items: ["a"] });
				expect(contents(session)).toEqual(["a"]);
				await result;
			}
		});

		it("a subagent's call asks no backend; a call from an eval cell is asked like the model's own", async () => {
			const backend = tracker("tracker", true);
			backend.refusal = "no";
			const sub = await open([backend.extension], "tracker", { parentTaskPrefix: "0-Task" });
			const main = await open([backend.extension], "tracker");
			// What the eval and shell bridges pass.
			const context: AgentToolContext = {
				sessionManager: main.session.sessionManager,
				modelRegistry: main.session.modelRegistry,
				model: undefined,
				isIdle: () => true,
				hasQueuedMessages: () => false,
				abort: () => {},
				programmatic: true,
			};

			await call(sub.session, { op: "init", items: ["a"] });
			const result = await call(main.session, { op: "init", items: ["b"] }, undefined, context);

			expect(result.details?.uncommitted).toBe("refused");
			expect([contents(sub.session), contents(main.session), backend.asked.length]).toEqual([["a"], [], 1]);
		});

		it("a todo call made while the session closes fails unasked and keeps the list", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			const gate = Promise.withResolvers<void>();
			backend.hold = gate.promise;
			const entered = backend.entered();
			session.commitTodoPhases(list("a"));
			await entered;

			// The held replace keeps the close waiting; the harness disposes again afterwards, which is a no-op.
			const disposing = session.dispose();
			const result = await call(session, { op: "append", phase: "Work", items: ["b"] });
			gate.resolve();
			await disposing;

			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("was not asked");
			expect(contents(session)).toEqual(["a"]);
			expect(backend.asked).toEqual([]);
		});

		it("a backend that answers only after 10 s fails the call even when the handler timeout is longer", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			const gate = Promise.withResolvers<void>();
			backend.applyHold = gate.promise;
			testSetExtensionHandlerTimeoutMs(60_000);
			vi.useFakeTimers();
			let outcome: AgentToolResult<TodoToolDetails>;
			try {
				const asked = backend.entered();
				const result = call(session, { op: "init", items: ["a"] });
				await asked;
				vi.advanceTimersByTime(10_000);
				// After a timeout omp waits a moment for the handler to finish; a late answer ends that wait
				// without a timer, which fake timers would hold back.
				gate.resolve();
				outcome = await result;
			} finally {
				vi.useRealTimers();
			}

			expect(outcome.isError).toBe(true);
			expect(textOf(outcome)).toContain("did not answer within 10000 ms");
		});

		it("a commit made while a failed call's resend still waits is sent at once, and dispose does not drop it", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			testSetExtensionHandlerTimeoutMs(200);
			testSetSessionShutdownHandlerTimeoutMs(5);
			// Only the first call's apply never answers.
			backend.applyHold = Promise.withResolvers<void>().promise;
			const first = await call(session, { op: "init", items: ["a"] });
			backend.applyHold = undefined;
			const second = await call(session, { op: "init", items: ["b"] });
			await session.dispose();

			expect(first.isError).toBe(true);
			expect(second.isError).not.toBe(true);
			expect(tasksOf(backend).at(-1)).toEqual(["b"]);
		});

		it.each([
			["failed and waits for its late answer", true],
			["is still deciding", false],
		])("a call that %s when the session closes gets the list resent on exit", async (_, aborted) => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			testSetSessionShutdownHandlerTimeoutMs(5);
			await call(session, { op: "init", items: ["a"] });
			await settled(session);
			expect(tasksOf(backend)).toEqual([["a"]]);

			// The held apply never answers.
			backend.applyHold = Promise.withResolvers<void>().promise;
			const abort = new AbortController();
			const asked = backend.entered();
			const pending = call(session, { op: "append", phase: "Work", items: ["b"] }, abort.signal);
			await asked;
			if (aborted) abort.abort();
			await settled(session);
			const before = backend.calls.length;

			await session.dispose();
			const result = await pending;

			expect(result.isError).toBe(true);
			expect(backend.calls.length - before).toBe(1);
			expect(backend.calls.at(-1)?.phases).toEqual(session.getTodoPhases());
		});

		it.each([
			["is switched", "second"],
			["changes owner", "tracker"],
		])(
			"a backend that %s while apply decides fails the call, saves nothing, and the new one is neither asked nor sent an empty list",
			async (_label, secondId) => {
				const first = tracker(secondId === "second" ? "first" : "tracker", true);
				const second = tracker(secondId, true);
				second.refusal = "never";
				const { session } = await open(
					[first.extension, second.extension],
					secondId === "second" ? "first" : "tracker",
				);
				const gate = Promise.withResolvers<void>();
				first.applyHold = gate.promise;

				const asked = first.entered();
				const pending = call(session, { op: "init", items: ["a"] });
				await asked;
				if (secondId === "second") cfgTodoBackend.override(session.settings, "second");
				else {
					const holder = session.extensionRunner?.getTodoBackends().get("tracker")?.extension;
					session.extensionRunner?.setSuspendedExtensions(extension => extension === holder);
				}
				gate.resolve();
				const result = await pending;
				// The resend runs once the answer has settled, on microtasks only.
				await Bun.sleep(0);
				await settled(session);

				expect(result.isError).toBe(true);
				expect(textOf(result)).toContain("The todo backend changed");
				expect(contents(session)).toEqual([]);
				expect([second.asked, second.calls]).toEqual([[], []]);
			},
		);

		it("a failed call's resend that finds native selected reaches the backend asked once it is selected again, list unchanged or not", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			await call(session, { op: "init", items: ["a"] });
			await settled(session);
			backend.refusal = "no";
			const gate = Promise.withResolvers<void>();
			backend.applyHold = gate.promise;

			const asked = backend.entered();
			const pending = call(session, { op: "append", phase: "Work", items: ["b"] });
			await asked;
			cfgTodoBackend.override(session.settings, "native");
			gate.resolve();
			await pending;
			// As above: the resend's microtasks run before the backend is selected again.
			await Bun.sleep(0);
			cfgTodoBackend.override(session.settings, "tracker");
			session.commitTodoPhases(session.getTodoPhases());
			await settled(session);

			// Its apply ran, so it may still hold what it wrote.
			expect(tasksOf(backend)).toEqual([["a"], ["a"]]);
		});

		it("a call aborted before apply runs asks nothing and sends nothing, on exit either", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			const abort = new AbortController();
			abort.abort();
			// The registered tool's wrapper rejects an already-aborted call before the tool runs (see
			// agent-session-acp-permission.test.ts); the tool itself must still leave the backend alone.
			const result = await bareTodo(session).execute("call", { op: "init", items: ["a"] }, abort.signal);
			await session.dispose();

			expect(textOf(result)).toContain("aborted");
			expect([backend.asked, backend.calls]).toEqual([[], []]);
		});

		it("a session that begins closing while apply decides fails the call and saves nothing", async () => {
			const backend = tracker("tracker", true);
			const { session } = await open([backend.extension], "tracker");
			const gate = Promise.withResolvers<void>();
			backend.applyHold = gate.promise;

			const asked = backend.entered();
			const pending = call(session, { op: "init", items: ["a"] });
			await asked;
			session.beginDispose();
			gate.resolve();
			const result = await pending;

			expect(result.isError).toBe(true);
			expect(textOf(result)).toContain("The session closed");
			expect(contents(session)).toEqual([]);
			await session.dispose();
		});

		const todoCall = (id: string, args: { op: string; items?: string[]; task?: string; phase?: string }) =>
			({ type: "toolCall", id, name: "todo", arguments: args }) as const;

		/** A session on the "veto" backend driven by a mock model answering `responses` in turn. */
		async function vetoSession(
			apply: TodoBackendDefinition["apply"],
			responses: MockResponse[],
			options: Partial<CreateAgentSessionOptions> = {},
		) {
			const opened = await open([pi => pi.registerTodoBackend({ id: "veto", replace() {}, apply })], "veto", {
				model: getBundledModel("anthropic", "claude-sonnet-4-5"),
				...options,
			});
			opened.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
			opened.session.agent.streamFn = createMockModel({ responses }).stream;
			const results = () => opened.session.messages.filter(m => m.role === "toolResult");
			const reminders = () =>
				opened.session.messages.filter(m => m.role === "custom" && m.customType === "todo-error-reminder");
			return { ...opened, results, reminders };
		}

		it("todo calls after bash in one message: apply sees the committed list; a refusal and a throw leave no retry reminder, and only the throw is an extension error", async () => {
			// The bash executor reads the global settings: keep them in memory, off the user's agent.db.
			await Settings.init({ inMemory: true, cwd: dir.path() });
			// Written by the bash call itself as it ends: a real signal that it has finished.
			const marker = path.join(dir.path(), "bash-done");
			const asked: Array<{ op: string; bashDone: boolean; previous: TodoPhase[] }> = [];
			const { session, errors, results, reminders } = await vetoSession(
				async change => {
					const bashDone = await Bun.file(marker).exists();
					asked.push({ op: change.op, bashDone, previous: change.previous });
					if (change.op === "append") throw new TypeError("boom");
					if (change.op === "drop") return { block: true, reason: "not now" };
					if (change.op === "done" && !bashDone) return { block: true, reason: "bash still running" };
				},
				[
					{ content: [todoCall("i", { op: "init", items: ["x", "y"] })] },
					{ content: ["ok"] },
					{
						content: [
							// Real time: the bash call must still be running when an unscheduled todo call would be asked.
							{
								type: "toolCall",
								id: "b",
								name: "bash",
								arguments: { command: `sleep 0.2 && touch '${marker}'` },
							},
							todoCall("d", { op: "done", task: "x" }),
							todoCall("r", { op: "drop", task: "y" }),
							todoCall("t", { op: "append", phase: "More", items: ["z"] }),
						],
					},
					{ content: ["ok"] },
				],
				{ toolNames: ["read", "todo", "bash"] },
			);

			await session.prompt("go");
			await session.prompt("next");

			expect(asked.find(entry => entry.op === "done")?.bashDone).toBe(true);
			const statuses = Object.fromEntries(session.getTodoPhases()[0].tasks.map(task => [task.content, task.status]));
			expect(statuses.x).toBe("completed");
			expect(statuses.y).not.toBe("abandoned");
			const dropAsked = asked.find(entry => entry.op === "drop");
			expect(dropAsked?.previous[0].tasks.find(task => task.content === "x")?.status).toBe("completed");
			expect(results().find(m => m.toolCallId === "r")).toMatchObject({
				isError: true,
				details: { uncommitted: "refused" },
			});
			expect(results().find(m => m.toolCallId === "t")).toMatchObject({
				isError: true,
				details: { uncommitted: "stale" },
			});
			expect(errors).toEqual(["boom"]);
			expect(reminders()).toEqual([]);
		});

		it("a corrected retry the backend refuses clears the payload reminder of the failed call it retries", async () => {
			const { session, results, reminders } = await vetoSession(
				change => (change.op === "done" ? { block: true, reason: "not now" } : undefined),
				[
					{ content: [todoCall("i", { op: "init", items: ["x"] })] },
					{ content: ["ok"] },
					// A payload error, then its corrected retry, which the backend refuses.
					{
						content: [
							todoCall("bad", { op: "done", task: "no such task" }),
							todoCall("fixed", { op: "done", task: "x" }),
						],
					},
					{ content: ["ok"] },
					{ content: ["ok"] },
				],
			);

			await session.prompt("go");
			await session.prompt("next");
			await session.prompt("again");

			expect(results().find(m => m.toolCallId === "bad")).toMatchObject({ isError: true });
			expect(results().find(m => m.toolCallId === "fixed")).toMatchObject({ details: { uncommitted: "refused" } });
			expect(reminders()).toEqual([]);
		});

		it("time spent in a dialog the backend opens does not count against the apply timeout", async () => {
			const { session } = await open(
				[
					pi =>
						pi.registerTodoBackend({
							id: "ask",
							replace() {},
							async apply(_change, ctx) {
								await ctx.ui.confirm("Allow?", "todo change");
							},
						}),
				],
				"ask",
				{ start: false },
			);
			const runner = session.extensionRunner;
			if (!runner) throw new Error("session has no extension runner");
			// The handler budget pauses around dialogs only when the session has a UI.
			let confirmed = false;
			const confirm: ExtensionUIContext["confirm"] = async () => {
				confirmed = true;
				// A real delay: the runner's handler budget is a real timer, and the dialog must outlast it.
				await Bun.sleep(400);
				return true;
			};
			const ui: ExtensionUIContext = { ...runner.getUIContext(), confirm };
			await initializeExtensions(session, {
				reportSendError: () => {},
				reportRuntimeError: () => {},
				mode: "tui",
				uiContext: ui,
			});
			testSetExtensionHandlerTimeoutMs(200);

			const result = await call(session, { op: "init", items: ["a"] });

			expect(confirmed).toBe(true);
			expect(result.isError).not.toBe(true);
			expect(contents(session)).toEqual(["a"]);
		});
	});
});

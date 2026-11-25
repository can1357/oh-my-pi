/**
 * Contracts: /vibe mode toggle on InteractiveMode. Vibe tools exist only while the mode is on;
 * entering activates exactly `read`, parent-owned `todo` and the vibe tools; exiting removes the
 * vibe tools and restores the pre-vibe active toolset exactly, including the empty set.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { ModeCommandResult } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm, VIBE_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { VIBE_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";
import { key, sendKey } from "./ui/composer/harness";

function stubTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ value: "string" }),
		strict: true,
		async execute() {
			return { content: [{ type: "text", text: `${name} executed` }] };
		},
	};
}

/** Session config registering stub `tools` (built-in: `builtIns`) and stub vibe tools. */
const toolConfig = (tools: string[], builtIns = tools): Partial<AgentSessionConfig> => ({
	toolRegistry: new Map(tools.map(name => [name, stubTool(name)])),
	builtInToolNames: builtIns,
	createVibeTools: () => VIBE_TOOL_NAMES.map(stubTool),
});

const vibeEntryCount = (manager: SessionManager): number =>
	manager.getEntries().filter(entry => entry.type === "mode_change" && entry.mode === "vibe").length;

/** Drain the microtasks in which an unguarded schedule would act. */
async function ticks(): Promise<void> {
	for (let index = 0; index < 5; index++) await Promise.resolve();
}

interface Fixture {
	session: AgentSession;
	mode: InteractiveMode;
}

describe("InteractiveMode vibe mode toggle", () => {
	let streamFn: StreamFn | undefined;
	let storage: FileSessionStorage;
	const fixtures: Fixture[] = [];
	const h = useModeHarness({
		eventBus: true,
		sessionManager: dir => SessionManager.create(dir, dir, (storage = new FileSessionStorage())),
		agent: {
			convertToLlm,
			streamFn: (...args) => {
				if (!streamFn) throw new Error("No test stream configured");
				return streamFn(...args);
			},
		},
		session: () => toolConfig(["read", "todo"]),
	});

	beforeEach(() => {
		streamFn = undefined;
		VibeSessionRegistry.resetGlobalForTests();
		// prompt() preflights credentials via modelRegistry.getApiKey.
		vi.spyOn(h.modelRegistry, "getApiKey").mockResolvedValue("test-key");
	});

	afterEach(async () => {
		while (fixtures.length > 0) await close(fixtures[0]!);
		VibeSessionRegistry.resetGlobalForTests();
	});

	/** Another session over stub `tools` (built-in: `builtIns`), with its own mode. */
	function openMode(tools: string[], builtIns = tools, config: Partial<AgentSessionConfig> = {}): Fixture {
		const session = new AgentSession({
			agent: new Agent({
				initialState: { model: h.model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: (...args) => streamFn!(...args),
			}),
			sessionManager: SessionManager.create(h.dir, h.dir),
			settings: Settings.isolated(),
			modelRegistry: h.modelRegistry,
			...toolConfig(tools, builtIns),
			...config,
		});
		const frame = createModeTerminal().frame;
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, new EventBus(), frame);
		const fixture = { session, mode };
		fixtures.push(fixture);
		return fixture;
	}

	async function close(fixture: Fixture): Promise<void> {
		fixtures.splice(fixtures.indexOf(fixture), 1);
		fixture.mode.stop();
		await fixture.session.dispose();
	}

	/** Inits `fixture`, activates `active`, enters vibe and persists the session; returns its file. */
	async function persistVibe({ session, mode }: Fixture = h, active?: string[]): Promise<string> {
		await mode.init({ suppressWelcomeIntro: true });
		if (active) await session.setActiveToolsByName(active);
		await mode.handleVibeModeCommand();
		await session.sessionManager.ensureOnDisk();
		const file = session.sessionFile;
		if (!file) throw new Error("Expected persisted session file");
		return file;
	}

	/** A session file on disk whose last mode change is `modeName`. */
	async function storedSession(modeName: "vibe" | "none"): Promise<string> {
		const manager = SessionManager.create(h.dir, h.dir);
		manager.appendModeChange(modeName);
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected target session file");
		await manager.close();
		return file;
	}

	/**
	 * Provider calls record whether they carried the Vibe directive and their tool names; call
	 * number `hang` streams until aborted, the rest finish at once.
	 */
	function scriptStream(hang?: number) {
		const calls: { vibe: boolean; tools: string[] }[] = [];
		const hung = Promise.withResolvers<void>();
		streamFn = (_model, context, options) => {
			calls.push({
				vibe: JSON.stringify(context).includes("<vibe-mode>"),
				tools: (context.tools ?? []).map(tool => tool.name),
			});
			const hanging = calls.length === hang;
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				if (!hanging) return stream.push({ type: "done", reason: "stop", message: createAssistantMessage("Done") });
				const aborted = () =>
					stream.push({ type: "error", reason: "aborted", error: createAssistantMessage("Aborted") });
				options?.signal?.addEventListener("abort", aborted, { once: true });
				hung.resolve();
			});
			return stream;
		};
		return { calls, hung: hung.promise };
	}

	it("restores a stashed draft after a local /vibe exit", async () => {
		const { mode } = h;
		await mode.init({ suppressWelcomeIntro: true });
		await mode.handleVibeModeCommand();
		mode.composer.setText("saved draft");
		sendKey(mode.composer.node, mode.composer.field, key("\x13"));
		mode.composer.setText("/vibe exit");
		mode.composer.setText(""); // Enter detaches the submitted text before onSubmit.

		await mode.composer.onSubmit?.("/vibe exit", ["/vibe exit"]);

		expect(mode.vibeModeEnabled).toBe(false);
		expect(mode.composer.text()).toBe("saved draft");
	});

	it.each<{ name: string; builtIns: string[]; inVibe: string[] }>([
		{ name: "preserves the parent Todo tool", builtIns: ["read", "todo"], inVibe: ["read", "todo"] },
		{ name: "keeps a same-named non-built-in Todo tool unavailable", builtIns: ["read"], inVibe: ["read"] },
	])("$name in Vibe mode and restores the exact pre-vibe toolset on exit", async ({ builtIns, inVibe }) => {
		const { session, mode } = openMode(["read", "todo"], builtIns);
		const all = ["read", "todo"];
		expect(session.getAllToolNames().toSorted()).toEqual(all);
		expect(session.getActiveToolNames()).toEqual([]);

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(true);
		expect(session.getActiveToolNames().toSorted()).toEqual([...inVibe, ...VIBE_TOOL_NAMES].toSorted());
		expect(session.getAllToolNames().toSorted()).toEqual([...all, ...VIBE_TOOL_NAMES].toSorted());

		// Toggle off: the empty previous toolset comes back; only the ephemeral vibe tools leave the registry.
		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(false);
		expect(session.getActiveToolNames()).toEqual([]);
		expect(session.getAllToolNames().toSorted()).toEqual(all);
	});

	it.each<{ as: string; mounted: string[] }>([
		{ as: "a tool", mounted: [] },
		{ as: "a bash command", mounted: ["rewind"] },
	])("asks for a rewind of an open checkpoint outside Vibe mode only, with rewind as $as", async ({ mounted }) => {
		const names = ["read", "bash", "rewind"];
		const toolRegistry = new Map(names.map(name => [name, stubTool(name)]));
		toolRegistry.get("rewind")!.loadMode = "discoverable";
		const { session, mode } = openMode(names, names, {
			toolRegistry,
			toolCommands: {
				tools: toolRegistry,
				mountedNames: new Set(mounted),
				builtInNames: new Set(names),
				isActive: name => session.getActiveToolNames().includes(name),
			},
		});
		await session.setActiveToolsByName(names);
		expect(session.getMountedToolCommandNames()).toEqual(mounted);
		session.setCheckpointState({
			checkpointMessageCount: 0,
			checkpointEntryId: null,
			startedAt: new Date().toISOString(),
		});

		const { calls } = scriptStream();
		const answer = streamFn!;
		let first = 0;
		streamFn = (...args) => {
			// The model never rewinds: closing the checkpoint at the first reminder bounds the loop.
			if (calls.length > first) session.setCheckpointState(undefined);
			return answer(...args);
		};
		const requestsFor = async (text: string) => {
			first = calls.length;
			await session.prompt(text);
			await session.waitForIdle();
			return calls.length - first;
		};

		await mode.handleVibeModeCommand();
		expect(await requestsFor("Delegate this")).toBe(1);
		await mode.handleVibeModeCommand();
		expect(await requestsFor("Back to work")).toBe(2);
	});

	it("removes the Vibe directive from provider context on exit, also when queued during a model turn", async () => {
		const { calls, hung } = scriptStream(1);
		const prompt = h.session.prompt("Start normally");
		await hung;
		await h.mode.handleVibeModeCommand();
		const queued = h.session.agent.peekSteeringQueue();
		expect(queued.some(m => m.role === "custom" && m.customType === VIBE_MODE_CONTEXT_MESSAGE_TYPE)).toBe(true);

		await h.mode.handleVibeModeCommand();
		await prompt;
		await h.session.waitForIdle();
		await h.session.prompt("Use the restored tools");
		await h.mode.handleVibeModeCommand();
		await h.session.prompt("Delegate this");
		await h.mode.handleVibeModeCommand();
		await h.session.prompt("Use the restored tools");
		expect(calls.map(call => call.vibe)).toEqual([false, false, true, false]);
	});

	it("omits persisted Vibe directives from restored model context", () => {
		h.session.sessionManager.appendCustomMessageEntry(
			VIBE_MODE_CONTEXT_MESSAGE_TYPE,
			"<vibe-mode>stale</vibe-mode>",
			false,
		);
		const restored = convertToLlm(h.session.sessionManager.buildSessionContext().messages);
		expect(JSON.stringify(restored)).not.toContain("<vibe-mode>");
	});

	/**
	 * Exits Vibe during a model turn, running `queue` while teardown holds after its abort: the
	 * turn is cancelled, and nothing queued resumes the model until the vibe tools are gone.
	 */
	async function exitWhileQueued(queue: () => Promise<unknown>, during?: () => Promise<unknown>): Promise<void> {
		const { calls, hung } = scriptStream(1);
		await h.mode.handleVibeModeCommand();
		const prompt = h.session.prompt("Delegate this");
		await hung;
		expect(h.session.isStreaming).toBe(true);
		await during?.();
		const abortSettled = Promise.withResolvers<void>();
		const releaseTeardown = Promise.withResolvers<void>();
		const abort = h.session.abort.bind(h.session);
		vi.spyOn(h.session, "abort").mockImplementation(async options => {
			await abort(options);
			abortSettled.resolve();
			await releaseTeardown.promise;
		});
		const exit = h.mode.handleVibeModeCommand();
		await abortSettled.promise;
		await queue();
		await ticks();
		expect(calls).toHaveLength(1);
		releaseTeardown.resolve();

		await exit;
		await prompt;
		await h.session.waitForIdle();
		expect(calls).toHaveLength(2);
		for (const name of VIBE_TOOL_NAMES) expect(calls[1]!.tools).not.toContain(name);
		expect(h.session.getVibeModeState()).toBeUndefined();
		expect(h.session.getToolByName("vibe_spawn")).toBeUndefined();
	}

	it("cancels the turn and holds a user steer queued during Vibe teardown until the tools are removed", async () => {
		await exitWhileQueued(async () => {
			// The regular queue path clears its retry block, but must not clear the mode-exit suppression.
			await h.session.steer("and then do the other thing");
			await ticks();
			expect(h.session.agent.peekSteeringQueue()).toHaveLength(1);
		});
	});

	it("holds IRC wakes during Vibe teardown until the tools are removed", async () => {
		const irc = (id: string, body: string) =>
			h.session.deliverIrcMessage({ id, from: "peer", to: "me", body, ts: Date.now() });
		await exitWhileQueued(
			() => irc("m2", "second"),
			() => irc("m1", "first"),
		);
		const incoming = h.session.agent.state.messages.filter(
			message => message.role === "custom" && message.customType === "irc:incoming",
		);
		expect(incoming).toHaveLength(2);
	});

	it("preserves workers, Todo access, mode metadata and the active model on a same-session reload", async () => {
		const sessionFile = await persistVibe();
		const registry = VibeSessionRegistry.global();
		const suspend = vi.spyOn(registry, "suspendScope");
		const terminate = vi.spyOn(registry, "killAll");
		const rehydrate = registry.rehydrate.bind(registry);
		let rehydrateModel: string | undefined;
		vi.spyOn(registry, "rehydrate").mockImplementation(async parent => {
			rehydrateModel = parent.getActiveModelString?.();
			return rehydrate(parent);
		});

		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const readText = storage.readText.bind(storage);
		vi.spyOn(storage, "readText").mockImplementation(async filePath => {
			if (filePath === sessionFile) {
				reading.resolve();
				await release.promise;
			}
			return readText(filePath);
		});
		const switching = h.session.switchSession(sessionFile);
		await reading.promise;
		// Workers are suspended before the transcript is reread.
		const suspendedBeforeRead = suspend.mock.calls.length;
		release.resolve();
		expect(await switching).toBe(true);
		expect(suspendedBeforeRead).toBe(1);

		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "todo", ...VIBE_TOOL_NAMES]));
		expect(suspend).toHaveBeenCalledTimes(1);
		expect(terminate).not.toHaveBeenCalled();
		expect(vibeEntryCount(h.session.sessionManager)).toBe(1);
		// Workers resolve against the reopened session's active model, not the settings default.
		expect(rehydrateModel).toBe(`${h.model.provider}/${h.model.id}`);
	});

	// A source in vibe takes the teardown path that keeps the reduced live set, so re-entry must take
	// the target's persisted snapshot. A source outside vibe keeps its freshly built live set (here
	// with `bash`), which a stale persisted snapshot must not override.
	it.each<{ from: string; targetTools: string[]; sourceInVibe: boolean }>([
		{ from: "one vibe session into another", targetTools: ["read", "todo", "bash"], sourceInVibe: true },
		{ from: "outside vibe mode into a vibe session", targetTools: ["read", "todo"], sourceInVibe: false },
	])("restores the full pre-vibe toolset after switching from $from", async ({ targetTools, sourceInVibe }) => {
		const target = openMode(targetTools);
		const targetFile = await persistVibe(target, targetTools);
		expect(target.session.getActiveToolNames()).not.toContain("bash");
		await close(target);

		const all = ["bash", "read", "todo"];
		const { session, mode } = openMode(all);
		await mode.init({ suppressWelcomeIntro: true });
		await session.setActiveToolsByName(all);
		if (sourceInVibe) await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(sourceInVibe);

		expect(await session.switchSession(targetFile)).toBe(true);
		expect(mode.vibeModeEnabled).toBe(true);
		expect(session.getActiveToolNames()).not.toContain("bash");

		await mode.handleVibeModeCommand();
		expect(mode.vibeModeEnabled).toBe(false);
		expect(session.getActiveToolNames().toSorted()).toEqual(all);
	});

	it("suspends the old scope without tombstones when switching to another vibe parent", async () => {
		await persistVibe();
		const originalSessionId = h.session.sessionManager.getSessionId();
		const targetFile = await storedSession("vibe");
		const registry = VibeSessionRegistry.global();
		const suspend = vi.spyOn(registry, "suspendScope");
		const terminate = vi.spyOn(registry, "killAll");

		expect(await h.session.switchSession(targetFile)).toBe(true);
		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(suspend).toHaveBeenCalledTimes(1);
		expect(suspend.mock.calls[0]?.[0]).toMatchObject({ parentSessionId: originalSessionId });
		expect(terminate).not.toHaveBeenCalled();
		expect(vibeEntryCount(h.session.sessionManager)).toBe(1);
	});

	it("does not clobber the target's active tools with the source snapshot when switching out of vibe", async () => {
		// The source's pre-vibe snapshot is empty; vibe activates read, parent-owned todo and the vibe tools.
		await persistVibe();
		expect(await h.session.switchSession(await storedSession("none"))).toBe(true);
		expect(h.mode.vibeModeEnabled).toBe(false);
		// The vibe tools are gone, but the genuinely active `read` and `todo` survive.
		expect(h.session.getActiveToolNames()).toEqual(["read", "todo"]);
	});

	it("rejects new, drop, fork, and move transitions at the AgentSession boundary while vibe is active", async () => {
		const sessionFile = await persistVibe();
		const entryId = h.session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		for (const transition of [
			() => h.session.newSession(),
			() => h.session.newSession({ drop: true }),
			() => h.session.fork(),
			() => h.session.fork(entryId),
			() => h.session.moveSession(path.join(h.dir, "other-project")),
		]) {
			await expect(transition()).rejects.toThrow("Exit vibe mode first");
		}
		expect(h.session.sessionFile).toBe(sessionFile);
		expect(h.session.sessionManager.getCwd()).toBe(h.dir);
		expect(h.mode.vibeModeEnabled).toBe(true);
	});

	it("warns instead of rejecting for interactive session transitions while vibe is active", async () => {
		const sessionFile = await persistVibe();
		const warning = vi.spyOn(h.mode, "showWarning");
		await h.mode.handleClearCommand();
		await h.mode.handleDeleteCommand();
		await h.mode.handleForkCommand();
		await h.mode.handleMoveCommand(path.join(h.dir, "other-project"));
		expect(warning.mock.calls).toEqual(Array(4).fill(["Exit vibe mode first."]));
		expect(h.session.sessionFile).toBe(sessionFile);
		expect(h.mode.vibeModeEnabled).toBe(true);
	});

	it("keeps vibe mode and tools active after a real storage failure, then allows a retry", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.mode.handleVibeModeCommand();
		const activeTools = h.session.getActiveToolNames();
		const failure = Object.assign(new Error("journal atomic publish failed"), { code: "ENOSPC" });
		vi.spyOn(storage, "writeTextAtomic").mockRejectedValueOnce(failure);

		expect(String(await h.mode.handleVibeModeCommand().catch(error => error))).toContain(
			"journal atomic publish failed",
		);
		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(h.session.getVibeModeState()).toEqual({ enabled: true });
		expect(h.session.getActiveToolNames()).toEqual(activeTools);
		expect(vibeEntryCount(h.session.sessionManager)).toBe(1);

		await h.mode.handleVibeModeCommand();
		expect(h.mode.vibeModeEnabled).toBe(false);
	});

	it.each([
		{
			branch: "a tree branch",
			// A user turn taken in vibe mode, so the branch carries the vibe mode_change entry.
			take: async (session: AgentSession) => {
				const entryId = session.sessionManager.appendMessage({
					role: "user",
					content: "go",
					timestamp: Date.now(),
				});
				await session.sessionManager.ensureOnDisk();
				return session.branch(entryId);
			},
		},
		{
			branch: "a /btw branch",
			take: async (session: AgentSession) => {
				await session.sessionManager.ensureOnDisk();
				const { sessionManager } = session;
				const answer = createAssistantMessage("because reasons");
				return session.branchFromBtw("why?", answer, sessionManager.getLeafId()!, sessionManager.getSessionId());
			},
		},
	])("exits vibe mode after $branch re-anchors the owner scope (issue #10468)", async ({ take }) => {
		// Status-line worktree discovery hits the native VCS addon during init; short-circuit it.
		vi.spyOn(vcs, "git").mockReturnValue(null);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
		await h.mode.init({ suppressWelcomeIntro: true });
		h.session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() - 2 });
		h.session.sessionManager.appendMessage(createAssistantMessage("seed response"));
		await h.mode.handleVibeModeCommand();
		const originalSessionId = h.session.sessionManager.getSessionId();

		expect((await take(h.session)).cancelled).toBe(false);
		expect(h.session.sessionManager.getSessionId()).not.toBe(originalSessionId);
		expect(h.mode.vibeModeEnabled).toBe(true);

		// Before the fix the owner scope stayed on the pre-branch session and this threw.
		await h.mode.handleVibeModeCommand();
		expect(h.mode.vibeModeEnabled).toBe(false);
		expect(h.session.getVibeModeState()).toBeUndefined();
	});

	it.each([
		{ order: "a concurrent /vibe joining activation", prompts: ["first prompt", "second prompt"] },
		{ order: "a skill vibe prompt before a concurrent plain prompt", prompts: ["/skill:skill-a do it", "plain"] },
		{ order: "a plain vibe prompt before a concurrent skill prompt", prompts: ["plain", "/skill:skill-a do it"] },
		{
			order: "two skill prompts behind a plain prompt",
			prompts: ["plain", "/skill:skill-a go", "/skill:skill-b go"],
		},
	])("keeps submission order for $order", async ({ prompts }) => {
		const gate = Promise.withResolvers<void>();
		vi.spyOn(h.session, "activateVibeTools").mockImplementation(() => gate.promise);
		for (const id of ["a", "b"]) {
			const filePath = path.join(h.dir, `skill-${id}.md`);
			await Bun.write(filePath, `---\nname: skill-${id}\n---\nSkill ${id} body.\n`);
			const skill: Skill = { name: `skill-${id}`, description: "", filePath, baseDir: h.dir, source: "test" };
			h.mode.skillCommands.set(`skill:skill-${id}`, skill);
		}
		const order: string[] = [];
		vi.spyOn(h.session, "prompt").mockImplementation(async text => {
			order.push(text);
			return true;
		});
		vi.spyOn(h.session, "promptCustomMessage").mockImplementation(async message => {
			const text = typeof message.content === "string" ? message.content : "";
			order.push(`/skill:skill-${/Skill (\w) body/.exec(text)?.[1]}`);
			return true;
		});
		// Faithful main-loop dispatch: the waiter-delivered prompt travels the real
		// getUserInput → submit path, so waiter-vs-steer order is agent-visible.
		const loop = (async () => {
			const input = await h.mode.getUserInput();
			if (!h.mode.markPendingSubmissionStarted(input)) return;
			try {
				await h.session.prompt(input.text, {
					images: input.images,
					streamingBehavior: input.streamingBehavior ?? "followUp",
				});
			} finally {
				h.mode.finishPendingSubmission(input);
			}
		})();
		await ticks();

		// Each submit parks on tool activation; none dispatches on the stale toolset or overtakes another.
		const submitted: Promise<ModeCommandResult>[] = [];
		for (const text of prompts) {
			submitted.push(h.mode.handleVibeModeCommand(text));
			await ticks();
		}
		expect(h.mode.vibeModeEnabled).toBe(false);
		expect(order).toEqual([]);

		gate.resolve();
		// Wall-clock bound: a skill parked on its successor's link stalls >=2s (200 sequential 10ms
		// sleeps); the fixed path does millisecond-scale I/O. Fake timers cannot drive the file reads.
		const startedAt = performance.now();
		expect(await Promise.all(submitted)).toEqual(prompts.map(() => true));
		await loop;
		expect(h.mode.vibeModeEnabled).toBe(true);
		expect(order.map(text => text.split(" ")[0])).toEqual(prompts.map(text => text.split(" ")[0]));
		expect(performance.now() - startedAt).toBeLessThan(1500);
	});
});

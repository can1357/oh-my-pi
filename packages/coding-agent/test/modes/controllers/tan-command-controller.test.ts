import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { AsyncJobRegisterOptions, AsyncJobRunResult } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as nameGenerator from "@oh-my-pi/pi-coding-agent/task/name-generator";
import { SessionObserverRegistry } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { isWaitingOnOwnWork } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage } from "../../helpers/tcodingagen17";

interface CapturedJobRunContext {
	jobId: string;
	signal: AbortSignal;
	reportProgress: (text: string, details?: Record<string, unknown>) => Promise<void>;
}
type CapturedJobRun = (ctx: CapturedJobRunContext) => Promise<AsyncJobRunResult>;

interface TanSessionEvent {
	type: string;
	result?: unknown;
	aborted?: boolean;
	message?: AgentMessage;
	toolCallId?: string;
	toolName?: string;
	intent?: string;
}

interface CloneHandle {
	readonly messages: AgentMessage[];
	/** Emits a session event to every listener still subscribed. */
	emit(event: TanSessionEvent): void;
	/** Appends to the clone agent's history as the real dispatch does. */
	append(message: AgentMessage): void;
}

interface CloneOptions {
	/** Runs as the clone's `prompt`, handed what it needs to drive the clone's session. */
	prompt?: (clone: CloneHandle) => Promise<void>;
	abort?: () => void;
	sessionManager?: { appendSessionInit: (init: unknown) => void };
	/** The reply the clone's prompt ends on, after {@link CloneOptions.prompt}. */
	lastAssistantText?: string;
	/** How that reply stopped; defaults to a normal stop. */
	lastStopReason?: "stop" | "error";
	activeToolNames?: string[];
	enabledToolNames?: string[];
	mountedToolNames?: string[];
	/** Todo list the fork inherited from the parent. */
	todoPhases?: unknown[];
}

/** Minimal tan clone session stub covering the surface `TanCommandController` drives. */
function createCloneStub(overrides: CloneOptions = {}) {
	const messages: AgentMessage[] = [];
	const appendMessage = vi.fn((message: AgentMessage) => {
		messages.push(message);
	});
	const listeners = new Set<(event: TanSessionEvent) => void>();
	const activeToolNames = overrides.activeToolNames ?? ["read", "bash"];
	const clone = {
		agent: { appendMessage, state: { messages } },
		sessionManager: overrides.sessionManager,
		setTodoPhases: vi.fn(),
		getTodoPhases: vi.fn(() => overrides.todoPhases ?? []),
		getActiveToolNames: vi.fn(() => activeToolNames),
		getEnabledToolNames: vi.fn(() => overrides.enabledToolNames ?? activeToolNames),
		getMountedToolCommandNames: vi.fn(() => overrides.mountedToolNames ?? []),
		setActiveToolPresentation: vi.fn(async () => {}),
		subscribe: vi.fn((next: (event: TanSessionEvent) => void) => {
			listeners.add(next);
			return () => {
				listeners.delete(next);
			};
		}),
		isAdvisorActive: vi.fn(() => false),
		getToolByName: vi.fn(() => undefined),
		prompt: vi.fn(async (_text?: string, _options?: unknown) => {
			await overrides.prompt?.(handle);
			handle.emit({ type: "message_end", message: assistantMessage(overrides.lastAssistantText ?? "done") });
		}),
		waitForIdle: vi.fn(async () => {}),
		isRunActive: false,
		waitForRunEnd: vi.fn(async () => {}),
		getLastAssistantMessage: vi.fn(() =>
			assistantMessage(overrides.lastAssistantText ?? "done", {
				timestamp: 0,
				stopReason: overrides.lastStopReason ?? "stop",
			}),
		),
		abort: vi.fn(overrides.abort ?? (() => {})),
		dispose: vi.fn(async () => {}),
	};
	const handle: CloneHandle = {
		messages,
		emit: event => {
			for (const listener of listeners) listener(event);
		},
		append: appendMessage,
	};
	return {
		clone,
		appendMessage,
		messages,
		emit: handle.emit,
		get subscribed() {
			return listeners.size > 0;
		},
	};
}

/** Harness directories outlive `createContext`, so the `afterEach` below removes them. */
const harnessTempDirs: TempDir[] = [];

interface ContextOptions {
	agentId?: string;
	parentPromptCacheKey?: string;
	activeToolNames?: string[];
	enabledToolNames?: string[];
	preparedExtensions?: unknown;
	effectiveExtensionRoots?: unknown;
	extensionPaths?: unknown;
	messages?: AgentMessage[];
	generateTitle?: (context: string) => Promise<string | null>;
}

function createContext(overrides: ContextOptions = {}) {
	const tempDir = TempDir.createSync("omp-tan-controller-");
	harnessTempDirs.push(tempDir);
	const parentFile = path.join(tempDir.path(), "parent.jsonl");
	// The clone nests inside the parent's artifact directory, like a subagent.
	const parentArtifactsDir = parentFile.slice(0, -6);
	let capturedRun: CapturedJobRun | undefined;
	let capturedOptions: AsyncJobRegisterOptions | undefined;
	const sequence: string[] = [];
	const register = vi.fn((_type: string, _label: string, run: CapturedJobRun, options?: AsyncJobRegisterOptions) => {
		sequence.push("register");
		capturedRun = run;
		capturedOptions = options;
		return "job-123";
	});
	const generateTitle = vi.fn(overrides.generateTitle ?? (async (_context: string) => null));
	const activeToolNames = overrides.activeToolNames ?? ["read", "bash"];
	const session = {
		agent: { promptCacheKey: overrides.parentPromptCacheKey, normalizedTools: () => [] },
		model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		asyncJobManager: { register },
		sessionId: "parent-session",
		transcriptEpoch: 0,
		isSessionTransitioning: false,
		getPlanModeState: vi.fn((): PlanModeState | undefined => undefined),
		configuredThinkingLevel: vi.fn(() => undefined),
		systemPrompt: ["system prompt"],
		getActiveToolNames: vi.fn(() => activeToolNames),
		getEnabledToolNames: vi.fn(() => overrides.enabledToolNames ?? activeToolNames),
		getMountedToolCommandNames: vi.fn(() => []),
		modelRegistry: { authStorage: { marker: "auth" } },
		preparedExtensions: overrides.preparedExtensions,
		effectiveExtensionRoots: overrides.effectiveExtensionRoots,
		extensionPaths: overrides.extensionPaths,
		getAgentId: vi.fn(() => overrides.agentId),
		messages: overrides.messages ?? [],
		generateTitle,
		sendCustomMessage: vi.fn(async () => {
			sequence.push("sendCustomMessage");
		}),
	};
	const getArtifactsDir = vi.fn(() => parentArtifactsDir);
	const getSessionId = vi.fn(() => "parent-local-session");
	const parentArtifactManager = { dir: path.join(parentArtifactsDir, "local"), sessionDir: parentArtifactsDir };
	const sessionManager = {
		getHeader: vi.fn(() => undefined),
		getSessionFile: vi.fn(() => parentFile),
		getCwd: vi.fn(() => tempDir.path()),
		getSessionDir: vi.fn(() => tempDir.path()),
		getArtifactsDir,
		getSessionId,
		getArtifactManager: vi.fn(() => parentArtifactManager),
		ensureOnDisk: vi.fn(async () => {}),
		flush: vi.fn(async () => {}),
	};
	const cloneManager = {
		getSessionId: vi.fn(() => "tan-clone-session"),
		getSessionFile: vi.fn(() => path.join(parentArtifactsDir, "clone.jsonl")),
		appendCustomEntry: vi.fn(),
		adoptArtifactManager: vi.fn(),
		close: vi.fn(async () => {}),
	} as unknown as SessionManager;
	const eventBus = new EventBus();
	const ctx = {
		session,
		sessionManager,
		eventBus,
		settings: Settings.isolated({ "task.enableLsp": true }),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError: vi.fn(),
		rebuildChatFromMessages: vi.fn(),
		dispatchTangent: vi.fn(() => ({ start: vi.fn(), [Symbol.dispose]: vi.fn() })),
	} as unknown as InteractiveModeContext;
	const fork = vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(cloneManager);
	return {
		eventBus,
		tempDir,
		parentFile,
		parentArtifactsDir,
		cloneManager,
		ctx,
		session,
		fork,
		getArtifactsDir,
		getSessionId,
		register,
		generateTitle,
		sequence,
		get capturedRun() {
			return capturedRun;
		},
		get agentId() {
			return capturedOptions?.agentId;
		},
	};
}

/** Dispatches `/tan <work>` against a clone stub; `run` executes the registered background job. */
async function dispatch(
	work: string,
	options: { context?: ContextOptions; clone?: CloneOptions; images?: ImageContent[] } = {},
) {
	const harness = createContext(options.context);
	const stub = createCloneStub(options.clone);
	const create = vi
		.spyOn(sdkModule, "createAgentSession")
		.mockResolvedValue({ session: stub.clone } as unknown as CreateAgentSessionResult);
	expect(await new TanCommandController(harness.ctx).start(work, options.images)).toBe(true);
	return {
		harness,
		stub,
		clone: stub.clone,
		/** The options the clone session was created with. */
		created: () => create.mock.calls[0]?.[0],
		run: (signal = new AbortController().signal) =>
			harness.capturedRun!({ jobId: "job-123", signal, reportProgress: async () => {} }),
		/** Roles of the messages the controller appended to the clone, in order. */
		appendedRoles: () => stub.appendMessage.mock.calls.map(([message]) => message.role),
	};
}

const userRequest = (text: string): AgentMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	attribution: "user",
	timestamp: Date.now(),
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of harnessTempDirs.splice(0)) dir[Symbol.dispose]();
});

describe("TanCommandController", () => {
	it("rejects empty work before forking", async () => {
		const harness = createContext();
		expect(await new TanCommandController(harness.ctx).start("   ")).toBe(false);
		expect(harness.fork).not.toHaveBeenCalled();
		expect(harness.ctx.showStatus).toHaveBeenCalledWith("Usage: /tan <work>");
	});

	it("is refused in plan mode, whose write guard the clone would not have", async () => {
		const harness = createContext();
		harness.session.getPlanModeState.mockReturnValue({ enabled: true, planFilePath: "local://x-plan.md" });
		expect(await new TanCommandController(harness.ctx).start("edit a file")).toBe(false);
		expect(harness.fork).not.toHaveBeenCalled();
		expect(harness.ctx.showError).toHaveBeenCalledWith("/tan is not available in plan mode.");
	});

	it("still removes the clone and refuses when closing its transcript fails", async () => {
		const naming = Promise.withResolvers<string | null>();
		const harness = createContext({ generateTitle: () => naming.promise });
		const cloneFile = Promise.withResolvers<string>();
		harness.fork.mockImplementation(async (...args) => {
			const file = args[4]!.sessionFile!;
			await Bun.write(file, "{}\n");
			cloneFile.resolve(file);
			return harness.cloneManager;
		});
		vi.spyOn(harness.cloneManager, "close").mockRejectedValue(new Error("disk full"));
		const started = new TanCommandController(harness.ctx).start("write the release note");
		harness.session.transcriptEpoch++;
		naming.resolve(null);
		expect(await started).toBe(false);
		expect(await Bun.file(await cloneFile.promise).exists()).toBe(false);
	});

	it.each(["cleared", "switched"])(
		"does not start when the session was %s while the agent was being named",
		async change => {
			const naming = Promise.withResolvers<string | null>();
			const harness = createContext({ generateTitle: () => naming.promise });
			const started = new TanCommandController(harness.ctx).start("write the release note");
			if (change === "cleared") harness.session.transcriptEpoch++;
			else harness.getSessionId.mockReturnValue("other-session");
			naming.resolve(null);
			expect(await started).toBe(false);
			expect(harness.register).not.toHaveBeenCalled();
		},
	);

	it("forks with breadcrumb suppression, registers under Main, and dispatches after receiving the job id", async () => {
		const { harness } = await dispatch("write the release note");
		const sessionFile = path.join(harness.parentArtifactsDir, `${harness.agentId}.jsonl`);
		expect(harness.fork).toHaveBeenCalledWith(
			harness.parentFile,
			harness.tempDir.path(),
			harness.parentArtifactsDir,
			undefined,
			{
				trigger: "tan",
				copyArtifacts: false,
				suppressBreadcrumb: true,
				sessionFile,
				resetInheritedCost: true,
				repairInterruptedTail: true,
			},
		);
		expect(harness.register).toHaveBeenCalledWith("task", "/tan write the release note", expect.any(Function), {
			ownerId: MAIN_AGENT_ID,
			agentId: expect.any(String) as unknown as string,
			request: "write the release note",
			startTime: expect.any(Number) as unknown as number,
		});
		expect(harness.sequence).toEqual(["register", "sendCustomMessage"]);
		expect(harness.session.sendCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "background-tan-dispatch",
				excludeFromContext: true,
				details: { jobId: "job-123", agentId: harness.agentId, work: "write the release note", sessionFile },
			}),
		);
		expect(harness.ctx.showStatus).toHaveBeenCalledWith(`Dispatched background tan ${harness.agentId}`, {
			kind: "state",
		});
	});

	it("names the clone from the small model's title of its request and the parent's latest turns", async () => {
		const { harness } = await dispatch("do the same for the uploader", {
			context: {
				messages: [
					{ role: "user", content: "add jittered backoff to RetryPolicy", attribution: "user", timestamp: 1 },
					assistantMessage("RetryPolicy now backs off with full jitter."),
				],
				generateTitle: async () => "Uploader retry-backoff",
			},
		});
		// Parent turns lead, oldest first; the tan's request is the final user turn.
		expect(harness.generateTitle.mock.calls[0]?.[0]).toMatch(
			/jittered backoff to RetryPolicy[\s\S]*backs off with full jitter[\s\S]*<user>\ndo the same for the uploader\n<\/user>\n<\/chat>$/,
		);
		expect(harness.agentId).toBe("UploaderRetryBackoff");
		expect(harness.fork.mock.calls[0]?.[4]?.sessionFile).toBe(
			path.join(harness.parentArtifactsDir, "UploaderRetryBackoff.jsonl"),
		);
	});

	it("leaves out parent turns that do not fit the name budget beside the request", async () => {
		const { harness } = await dispatch(`audit the uploader ${"carefully ".repeat(195)}`.trim(), {
			context: {
				messages: [
					{ role: "user", content: "add jittered backoff to RetryPolicy", attribution: "user", timestamp: 1 },
				],
			},
		});
		const context = harness.generateTitle.mock.calls[0]?.[0];
		expect(context).toContain("audit the uploader");
		expect(context).not.toContain("RetryPolicy");
	});

	it("falls back to a random name when naming fails, never reusing a transcript already on disk", async () => {
		vi.spyOn(nameGenerator, "generateTaskName").mockReturnValue("SwiftFalcon");
		const harness = createContext({
			generateTitle: async () => {
				throw new Error("smol model unavailable");
			},
		});
		await Bun.write(path.join(harness.parentArtifactsDir, "SwiftFalcon.jsonl"), "");
		expect(await new TanCommandController(harness.ctx).start("write the release note")).toBe(true);
		expect(harness.agentId).toBe("SwiftFalcon-2");
	});

	it("never names the clone after the local:// root, so a failed start keeps the root's files", async () => {
		vi.spyOn(nameGenerator, "generateTaskName").mockReturnValue("local");
		const harness = createContext();
		const planPath = path.join(harness.parentArtifactsDir, "local", "PLAN.md");
		await Bun.write(planPath, "the plan");
		harness.fork.mockRejectedValue(new Error("fork failed"));
		expect(await new TanCommandController(harness.ctx).start("write the plan")).toBe(false);
		expect(harness.ctx.showError).toHaveBeenCalledWith("fork failed");
		expect(await Bun.file(planPath).exists()).toBe(true);
		expect(await Bun.file(planPath).text()).toBe("the plan");
		expect(harness.fork.mock.calls[0]?.[4]?.sessionFile).toBe(path.join(harness.parentArtifactsDir, "local-2.jsonl"));
	});

	it("keeps the dispatching session's local:// root after the interactive session switches", async () => {
		const tan = await dispatch("read local://paste-1.md");
		tan.harness.getArtifactsDir.mockReturnValue(path.join(tan.harness.tempDir.path(), "other-session"));
		tan.harness.getSessionId.mockReturnValue("other-session");
		await tan.run();
		const opts = tan.created()?.localProtocolOptions;
		if (!opts) throw new Error("localProtocolOptions was not passed");
		expect(resolveLocalRoot(opts)).toBe(path.join(tan.harness.parentArtifactsDir, "local"));
		// Keyed off the session-manager id (not `session.sessionId`), matching the parent's local:// writes.
		expect(opts.getSessionId?.()).toBe("parent-local-session");
	});

	describe("while its run awaits descendant work", () => {
		async function awaitingRun(work: string, signal?: AbortSignal) {
			const tan = await dispatch(work, {
				clone: { lastAssistantText: "preliminary answer; descendant work is pending" },
			});
			const waiting = Promise.withResolvers<void>();
			const runEnded = Promise.withResolvers<void>();
			tan.clone.isRunActive = true;
			tan.clone.waitForRunEnd.mockImplementation(async () => {
				waiting.resolve();
				await runEnded.promise;
			});
			return { ...tan, waiting, runEnded, result: tan.run(signal) };
		}

		it("keeps the tangent alive until its run ends with the final answer", async () => {
			const tan = await awaitingRun("integrate descendant results");
			try {
				// Racing the wait against completion makes a premature return fail immediately.
				expect(
					await Promise.race([tan.waiting.promise.then(() => "waiting"), tan.result.then(() => "returned")]),
				).toBe("waiting");
				expect(tan.clone.dispose).not.toHaveBeenCalled();
				const answer = "final answer incorporating the descendant results";
				tan.stub.emit({ type: "message_end", message: assistantMessage(answer) });
				tan.runEnded.resolve();
				expect((await tan.result).text).toBe(answer);
				expect(tan.clone.dispose).toHaveBeenCalledTimes(1);
			} finally {
				tan.runEnded.resolve();
				await tan.result;
			}
		});

		it("cancels the tangent and disposes its clone", async () => {
			const abort = new AbortController();
			const tan = await awaitingRun("wait for a descendant", abort.signal);
			try {
				await tan.waiting.promise;
				abort.abort();
				await expect(tan.result).rejects.toThrow();
				expect(tan.clone.abort).toHaveBeenCalledTimes(1);
				expect(tan.clone.dispose).toHaveBeenCalledTimes(1);
				expect(tan.clone.getLastAssistantMessage).not.toHaveBeenCalled();
			} finally {
				tan.runEnded.resolve();
				await tan.result.catch(() => {});
			}
		});
	});

	// Regression: the clone shares the parent's ModelRegistry; built without the parent's extensions,
	// the SDK's syncExtensionSources prune would unregister extension providers from it ("No API key
	// found for <provider>"). An empty prepared list collapses to undefined so the path fallback wins.
	it.each([
		[
			"prepared extensions",
			[{ path: "/ext/provider.ts", resolvedPath: "/ext/provider.ts", factory: null, error: null }],
		],
		["an empty prepared list", []],
	] as [string, PreparedExtension[]][])(
		"forwards the parent's %s and root policy so the child rebinds runtime providers",
		async (_label, prepared) => {
			const effectiveExtensionRoots: EffectiveExtensionRoots = {
				explicit: ["/ext/provider.ts"],
				mode: "explicit-only",
				configured: [],
				configuredLevel: "user",
			};
			const extensionPaths = ["/ext/provider.ts"];
			const tan = await dispatch("chase the tangent", {
				context: { preparedExtensions: prepared, effectiveExtensionRoots, extensionPaths },
			});
			await tan.run();
			const opts = tan.created();
			expect(opts?.preloadedPreparedExtensions).toBe(prepared.length ? prepared : undefined);
			expect(opts?.preloadedExtensionPaths).toEqual(extensionPaths);
			expect(opts?.extensionRoots?.()).toBe(effectiveExtensionRoots);
			expect(opts?.disableExtensionDiscovery).toBe(true);
		},
	);

	it("aborts the cloned agent when the background job signal aborts", async () => {
		const promptStarted = Promise.withResolvers<void>();
		const abortObserved = Promise.withResolvers<void>();
		const tan = await dispatch("follow the tangent", {
			context: { agentId: MAIN_AGENT_ID },
			clone: {
				prompt: async () => {
					promptStarted.resolve();
					await abortObserved.promise;
				},
				abort: () => abortObserved.resolve(),
				lastAssistantText: "finished",
			},
		});
		const abort = new AbortController();
		const result = tan.run(abort.signal);
		await promptStarted.promise;
		abort.abort();
		expect(await result).toEqual({ text: "finished", agentOutputPublished: false });
		expect(tan.clone.abort).toHaveBeenCalled();
		expect(tan.clone.dispose).toHaveBeenCalled();
		expect(tan.created()).toEqual(
			expect.objectContaining({
				providerPromptCacheKey: "parent-session",
				parentTaskPrefix: tan.harness.agentId,
				agentDisplayName: "tan",
			}),
		);
	});

	it("parents the clone to the spawning agent and pins the parent's own pinned cache key", async () => {
		// A parent that is itself a fork/tan caches under `agent.promptCacheKey`, not its session id.
		const tan = await dispatch("follow the tangent", {
			context: { agentId: "FocusedParent", parentPromptCacheKey: "grandparent-cache-key" },
		});
		await tan.run();
		const opts = tan.created();
		// The clone's own id doubles as its artifact prefix, never as its parent link.
		expect(opts?.parentAgentId).toBe("FocusedParent");
		expect(opts?.parentTaskPrefix).toBe(tan.harness.agentId);
		expect(opts?.parentTaskPrefix).not.toBe("FocusedParent");
		expect(opts?.providerPromptCacheKey).toBe("grandparent-cache-key");
		expect(opts?.providerSessionId).toMatch(/^parent-session:tan:/);
	});

	it("parks the finished tan in the registry so it stays visible in the Agent Hub", async () => {
		const appendSessionInit = vi.fn();
		const registry = AgentRegistry.global();
		const setStatus = vi.spyOn(registry, "setStatus");
		const detachSession = vi.spyOn(registry, "detachSession");
		const unregister = vi.spyOn(registry, "unregister");
		const tan = await dispatch("park me", { clone: { sessionManager: { appendSessionInit } } });

		expect((await tan.run()).text).toBe("done");
		expect(appendSessionInit).toHaveBeenCalledWith({
			systemPrompt: ["system prompt"],
			task: "park me",
			tools: ["read", "bash"],
			namedTools: ["read", "bash"],
			limitExtensionToolsToNamed: true,
			mountedTools: [],
		});
		// Parked (not unregistered) before dispose; the hub reads its transcript from the session file.
		expect(setStatus).toHaveBeenCalledWith(tan.harness.agentId, "parked");
		expect(detachSession).toHaveBeenCalledWith(tan.harness.agentId);
		expect(tan.clone.dispose).toHaveBeenCalled();
		expect(unregister).not.toHaveBeenCalled();
	});

	// Regression: a tan's first run sent no observer frames, so its tray card read "Thinking"
	// for the whole run, even while the tan only waited on its own background job.
	it("reports its run to subagent observers, as waiting while it blocks on its own work", async () => {
		const waitStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const tan = await dispatch("rebuild and reshoot", {
			clone: {
				prompt: async stub => {
					stub.emit({ type: "tool_execution_start", toolCallId: "call-1", toolName: "wait", intent: "rebuild" });
					waitStarted.resolve();
					await release.promise;
				},
			},
		});
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(tan.harness.eventBus, tan.harness.eventBus);
		const result = tan.run();
		try {
			await waitStarted.promise;
			const running = observers.getSession(tan.harness.agentId!);
			expect(running?.status).toBe("active");
			expect(isWaitingOnOwnWork(running?.progress)).toBe(true);
		} finally {
			release.resolve();
		}
		expect((await result).text).toBe("done");
		expect(observers.getSession(tan.harness.agentId!)?.status).toBe("completed");
	});

	// Regression: a finished tan never wrote `<id>.md`, so `agent://<id>` showed its progress
	// and claimed it had no final output yet.
	it("publishes its final report as the output agent:// serves", async () => {
		const report = "Findings: the delivery queue drops results on retry.";
		const tan = await dispatch("review the delivery queue", { clone: { lastAssistantText: report } });

		expect(await tan.run()).toEqual({ text: report, agentOutputPublished: true });
		const published = path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`);
		expect(await Bun.file(published).text()).toBe(report);
	});

	// Regression: id allocation skips `.json` files, so an orphan `<id>.json` paired with the
	// published `<id>.md` and `agent://<id>/<field>` answered with another agent's data.
	it("drops a stale structured sidecar when it publishes its report", async () => {
		const tan = await dispatch("review the delivery queue", { clone: { lastAssistantText: "the report" } });
		const sidecar = path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.json`);
		await Bun.write(sidecar, '{"verdict":"from another agent"}');

		expect((await tan.run()).agentOutputPublished).toBe(true);
		expect(await Bun.file(sidecar).exists()).toBe(false);
	});

	it("publishes nothing when its run ends on a provider error", async () => {
		const tan = await dispatch("review the delivery queue", {
			clone: { lastAssistantText: "the report", lastStopReason: "error" },
		});

		expect((await tan.run()).agentOutputPublished).toBe(false);
		const published = path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`);
		expect(await Bun.file(published).exists()).toBe(false);
	});

	// Regression: a cancel landing while the report was written left `<id>.md` behind, so
	// `agent://<id>` served the output of a tan that ended aborted.
	it("publishes nothing when it is cancelled while writing its report", async () => {
		const tan = await dispatch("review the delivery queue", { clone: { lastAssistantText: "the report" } });
		const abort = new AbortController();
		const write = artifacts.writeArtifact;
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
			const bytes = await write(file, content);
			abort.abort();
			return bytes;
		});

		expect(await tan.run(abort.signal)).toEqual({ text: "the report", agentOutputPublished: false });
		const published = path.join(tan.harness.parentArtifactsDir, `${tan.harness.agentId}.md`);
		expect(await Bun.file(published).exists()).toBe(false);
	});

	it("copies and persists the full enabled tool set and its mounted tool commands", async () => {
		const enabledToolNames = ["eval", "read", "bash", "ast_grep"];
		const appendSessionInit = vi.fn();
		const tan = await dispatch("preserve bridge tools", {
			context: { activeToolNames: ["eval"], enabledToolNames },
			clone: {
				sessionManager: { appendSessionInit },
				activeToolNames: ["eval"],
				enabledToolNames,
				mountedToolNames: ["ast_grep"],
			},
		});
		await tan.run();
		expect(tan.created()?.toolNames).toEqual(enabledToolNames);
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ tools: enabledToolNames, mountedTools: ["ast_grep"] }),
		);
	});

	describe("assignment todo", () => {
		const parentTodos = [{ name: "Parent", tasks: [{ content: "parent work", status: "in_progress" }] }];

		it("replaces inherited parent todos with the assignment when the tan has the todo tool", async () => {
			const tan = await dispatch("follow the tangent", {
				clone: { activeToolNames: ["read", "todo"], todoPhases: parentTodos },
			});
			await tan.run();
			const assignment = [{ name: "Assignment", tasks: [{ content: "follow the tangent", status: "in_progress" }] }];
			expect(tan.clone.setTodoPhases).toHaveBeenCalledWith(assignment);
			expect(tan.harness.cloneManager.appendCustomEntry).toHaveBeenCalledWith("user_todo_edit", {
				phases: assignment,
			});
		});

		it("seeds no uncloseable assignment todo when the tan lacks the todo tool", async () => {
			const tan = await dispatch("follow the tangent", {
				clone: { activeToolNames: ["read", "bash"], todoPhases: parentTodos },
			});
			await tan.run();
			// Inherited parent todos are still dropped, but nothing the tan cannot complete is added.
			expect(tan.clone.setTodoPhases).toHaveBeenCalledWith([]);
			expect(tan.harness.cloneManager.appendCustomEntry).toHaveBeenCalledWith("user_todo_edit", { phases: [] });
		});
	});

	describe("compaction", () => {
		const compactionEnd = { type: "auto_compaction_end", result: {}, aborted: false };

		it("restores the notice and request when compaction summarizes an already-dispatched turn", async () => {
			const tan = await dispatch("follow the tangent", {
				clone: {
					prompt: async stub => {
						stub.emit({ type: "agent_start" });
						stub.emit(compactionEnd);
					},
				},
			});
			await tan.run();

			// The notice's "request below" contract holds after the restore.
			expect(tan.appendedRoles()).toEqual(["developer", "developer", "user"]);
			expect(tan.stub.appendMessage.mock.calls[2]?.[0]).toEqual(
				expect.objectContaining({
					role: "user",
					content: [{ type: "text", text: "follow the tangent" }],
					attribution: "user",
				}),
			);
			// The listener is released once the tan finishes.
			expect(tan.stub.subscribed).toBe(false);
		});

		it("sends /tan images with the request and replays the admitted, template-expanded request", async () => {
			const screenshot: ImageContent = { type: "image", data: "cmF3", mimeType: "image/png" };
			const sourceNotice = {
				role: "custom",
				customType: "image-attachment",
				content: "Source path: `/tmp/shot.png`",
				display: false,
				attribution: "user",
				timestamp: 1,
			} as AgentMessage;
			const request: AgentMessage = {
				role: "user",
				content: [
					{ type: "text", text: "Review the block in this screenshot for layout bugs." },
					{ type: "image", data: "bm9ybWFsaXplZA==", mimeType: "image/webp" },
				],
				attribution: "user",
				timestamp: 1,
			};
			const tan = await dispatch("/review-shot", {
				images: [screenshot],
				clone: {
					// Admitted as its template expanded it, with the normalized image and hidden source notice.
					prompt: async stub => {
						stub.emit({ type: "agent_start" });
						stub.messages.push(sourceNotice, request);
						stub.emit({ type: "message_end", message: sourceNotice });
						stub.emit({ type: "message_end", message: request });
						stub.emit({ type: "auto_compaction_start" });
						stub.messages.length = 0;
						stub.emit(compactionEnd);
					},
				},
			});
			await tan.run();
			expect(tan.clone.prompt).toHaveBeenCalledWith("/review-shot", { attribution: "user", images: [screenshot] });
			expect(tan.stub.appendMessage.mock.calls.slice(1).map(([message]) => message)).toEqual([
				expect.objectContaining({ role: "developer" }),
				{ ...sourceNotice, timestamp: expect.any(Number) },
				{ ...request, timestamp: expect.any(Number) },
			]);
		});

		it("restores only the notice when compaction runs before the initial dispatch", async () => {
			// No agent_start yet: the real dispatch appends the request itself.
			const tan = await dispatch("follow the tangent", {
				clone: { prompt: async stub => void stub.emit(compactionEnd) },
			});
			await tan.run();
			expect(tan.appendedRoles()).toEqual(["developer", "developer"]);
		});

		it("does not re-append the request when compaction keeps it in context", async () => {
			const tan = await dispatch("follow the tangent", {
				clone: {
					prompt: async stub => {
						stub.emit({ type: "agent_start" });
						stub.append(userRequest("follow the tangent"));
						stub.emit(compactionEnd);
					},
				},
			});
			await tan.run();
			expect(tan.appendedRoles()).toEqual(["developer", "user"]);
			const requests = tan.stub.messages.filter(
				message =>
					message.role === "user" &&
					Array.isArray(message.content) &&
					message.content.some(part => part.type === "text" && part.text === "follow the tangent"),
			);
			expect(requests).toHaveLength(1);
		});
	});
});

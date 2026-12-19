import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { Context, Model, ProviderSessionState, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildParams as buildResponsesParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import type { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discovery from "@oh-my-pi/pi-coding-agent/task/discovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { localSession } from "../helpers/local-session";

interface RecordedRequest {
	provider: string;
	modelId: string;
	sessionId: string | undefined;
	cacheKey: string | undefined;
	state: Map<string, ProviderSessionState> | undefined;
	hadSiblingState: boolean | undefined;
	wireKey: unknown;
}

const FAMILY = "parent-lineage:task";

/** The `prompt_cache_key` the real Responses/Codex request builders would put on the wire. */
async function wireKeyFor(model: Model, context: Context, options: SimpleStreamOptions | undefined) {
	const cacheOptions = {
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		providerSessionState: options?.providerSessionState,
	};
	if (model.api === "openai-codex-responses") {
		const body = await buildTransformedCodexRequestBody(
			model as Model<"openai-codex-responses">,
			context,
			cacheOptions,
		);
		return body.prompt_cache_key;
	}
	if (model.api === "openai-responses") {
		return buildResponsesParams(model as Model<"openai-responses">, context, cacheOptions, undefined).params
			.prompt_cache_key;
	}
	return undefined;
}

function taskTool(session: AgentSession): TaskTool {
	return session.getToolByName("task") as TaskTool;
}

/** Two Task children keep their own conversation ids and response state, distinct from the parent lineage. */
function expectIsolatedChildren(requests: RecordedRequest[], parentLineage: string): void {
	const [a, b] = requests;
	expect(a?.sessionId).not.toBe(b?.sessionId);
	expect([a?.sessionId, b?.sessionId]).not.toContain(parentLineage);
	expect(a?.state).toBeInstanceOf(Map);
	expect(b?.state).toBeInstanceOf(Map);
	expect(a?.state).not.toBe(b?.state);
}

describe("task sibling prompt-cache routing", () => {
	const sessions: AgentSession[] = [];
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/**
	 * Real SDK sessions with network disabled: `keys` get runtime credentials, `online` is the one
	 * model a provider refresh discovers, `agentModel` overrides the `task` agent's model, and every
	 * stream request is recorded with its real wire `prompt_cache_key`. Requests inside `runTask`
	 * yield; all others answer with text.
	 */
	async function createHarness(options: { keys: string[]; online?: [string, string]; agentModel?: string }) {
		const directory = TempDir.createSync("omp-task-cache-");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
		const authStorage = await AuthStorage.create(":memory:");
		cleanups.push(() => directory.remove().catch(() => {}));
		cleanups.push(() => authStorage.close());
		for (const provider of options.keys) {
			authStorage.keys.setRuntime(
				provider,
				provider === "muse-code"
					? JSON.stringify({ oauthAccessToken: "test-oauth", apiKey: "test-key" })
					: "test-key",
			);
		}
		const online = options.online;
		const modelRegistry = new ModelRegistry(authStorage, directory.join("models.yml"), {
			fetch: async () =>
				Response.json({ data: [{ id: online?.[1], object: "model", created: 0, owned_by: "meta" }] }),
			cacheDbPath: ":memory:",
		});
		if (online) await modelRegistry.refreshProvider(online[0], "online");
		const settings = Settings.isolated({
			"task.structured": true,
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
		});
		vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
			agents: [
				{
					name: "task",
					description: "Review",
					systemPrompt: "Review the assignment.",
					source: "bundled",
					...(options.agentModel ? { model: [options.agentModel] } : {}),
				},
			],
			projectAgentsDir: null,
		});
		const realCreateSession = sdk.createAgentSession;
		vi.spyOn(sdk, "createAgentSession").mockImplementation(async sessionOptions => {
			const result = await realCreateSession(sessionOptions);
			sessions.push(result.session);
			return result;
		});
		const taskMock = createMockModel({
			handler: { content: [{ type: "toolCall", name: "yield", arguments: { data: { findings: [] } } }] },
		});
		const chatMock = createMockModel({ handler: { content: [{ type: "text", text: "Review complete." }] } });
		const requests: RecordedRequest[] = [];
		let inTask = false;
		const realSettingsStream = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slowMode) =>
			realSettingsStream(
				streamSettings,
				async (model, context, streamOptions) => {
					const state = streamOptions?.providerSessionState;
					requests.push({
						provider: model.provider,
						modelId: model.id,
						sessionId: streamOptions?.sessionId,
						cacheKey: streamOptions?.promptCacheKey,
						state,
						hadSiblingState: state?.has("test-response-state"),
						wireKey: await wireKeyFor(model, context, streamOptions),
					});
					state?.set("test-response-state", { close() {} });
					return (inTask ? taskMock : chatMock).stream(model, context, streamOptions);
				},
				slowMode,
			),
		);

		function find(provider: string, modelId: string): Model {
			const model = modelRegistry.find(provider, modelId);
			if (!model) throw new Error(`Model missing from offline catalog fixture: ${provider}/${modelId}`);
			return model;
		}
		async function createSession(sessionOptions: sdk.CreateAgentSessionOptions): Promise<AgentSession> {
			const { session } = await sdk.createAgentSession({
				cwd: directory.path(),
				agentDir: directory.path(),
				authStorage,
				modelRegistry,
				settings,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				rules: [],
				enableMCP: false,
				enableLsp: false,
				...sessionOptions,
			});
			return session;
		}
		function createParent(lineage: string, model: Model, providerPromptCacheKey?: string, taskKey?: string) {
			return createSession({
				model,
				providerSessionId: lineage,
				providerPromptCacheKey,
				taskPromptCacheKey: taskKey,
				sessionManager: SessionManager.create(directory.path(), directory.join(lineage)),
				toolNames: ["task"],
				spawns: "*",
			});
		}
		async function runTask(parent: AgentSession, name: string): Promise<void> {
			const manager = parent.asyncJobManager;
			if (!manager) throw new Error("Missing parent job manager");
			inTask = true;
			try {
				const result = await taskTool(parent).execute(name, { name, task: `Review ${name}.`, outputSchema: {} });
				const id = result.details?.async?.jobId;
				const job = id && manager.getJob(id);
				if (!job) throw new Error(`Task did not register a job: ${JSON.stringify(result)}`);
				// This harness joins the task itself; a follow-up to the idle parent would be an unrelated request.
				manager.acknowledgeDeliveries([job.id]);
				await job.promise;
				expect(job.status, job.errorText).toBe("completed");
			} finally {
				inTask = false;
			}
		}
		function childFor(sessionId: string | undefined): AgentSession {
			const child = sessions.find(session => session.agent.sessionId === sessionId);
			if (!child) throw new Error(`Expected a live Task child for ${sessionId}`);
			return child;
		}
		/** Forks `child` in place, then reopens both the original file (forkFrom) and the fork from disk. */
		async function forkAndReopen(child: AgentSession, model?: Model) {
			const originalFile = child.sessionManager.getSessionFile();
			if (!originalFile) throw new Error("Expected a persisted Task child");
			expect(await child.fork(undefined, { requireIdle: true })).toBe(true);
			await child.prompt("Continue after forking.");
			const after = [requests.at(-1)];
			const headers = [child.sessionManager.getHeader()?.taskPromptCacheKey];
			await child.sessionManager.flush();
			const forkFile = child.sessionManager.getSessionFile();
			if (!forkFile) throw new Error("Expected a persisted fork");
			await child.dispose();
			const forked = await SessionManager.forkFrom(originalFile, directory.path(), directory.join("fork"));
			const reopened = await SessionManager.open(forkFile, directory.path());
			for (const sessionManager of [forked, reopened]) {
				const session = await createSession({ model, sessionManager });
				await session.prompt("Continue the copied review.");
				after.push(requests.at(-1));
				headers.push(sessionManager.getHeader()?.taskPromptCacheKey);
			}
			return { after, headers };
		}
		return {
			directory,
			authStorage,
			settings,
			requests,
			find,
			createSession,
			createParent,
			runTask,
			childFor,
			forkAndReopen,
		};
	}

	function registryRef(child: AgentSession) {
		const ref = AgentRegistry.global()
			.list()
			.find(candidate => candidate.session === child);
		if (!ref?.sessionFile) throw new Error("Expected a revivable Task child");
		return { id: ref.id, sessionFile: ref.sessionFile };
	}

	async function revive(id: string): Promise<AgentSession> {
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park(id);
		return localSession(await lifecycle.ensureLive(id));
	}

	// Columns: lane, parent providerPromptCacheKey, parent taskPromptCacheKey, expected sibling cache key,
	// unopted parent. Unopted rows keep the parent on the bundled non-caching openai/gpt-5.4 lane while
	// the agent definition overrides the siblings onto the row's lane: an eligible lane must still mint
	// one family key, an ineligible one keeps each child's own wire identity.
	const P = "parent-provider-lineage:task";
	type LaneRow = readonly [string, string, string | undefined, string | undefined, string | undefined, boolean?];
	it.each<LaneRow>([
		["Muse standard provider-session fallback", "muse-code/muse-spark-1.3", undefined, undefined, P],
		["Muse provider-session fallback", "muse-code/muse-spark-1.3-contributor", undefined, undefined, P],
		["Wonder provider-session fallback", "muse-code/muse-wonder-1.0", undefined, undefined, P],
		["Wonder Contributor fallback", "muse-code/muse-wonder-1.0-contributor", undefined, undefined, P],
		["Wonder Full provider-session fallback", "muse-code/muse-wonder-full-1.0", undefined, undefined, P],
		["Wonder Full Contributor fallback", "muse-code/muse-wonder-full-1.0-contributor", undefined, undefined, P],
		["Wonder explicit parent key", "muse-code/muse-wonder-full-1.0-contributor", "explicit", "auto", "explicit:task"],
		["Muse explicit parent key", "muse-code/muse-spark-1.3-contributor", "explicit", "auto", "explicit:task"],
		["Muse nested lineage", "muse-code/muse-spark-1.3-contributor", undefined, "root:task", "root:task:task"],
		["Go Muse contributor sibling key", "opencode-go/muse-spark-1.3-contributor", undefined, undefined, P],
		// Only Contributor 1.3 was lane-verified on Go; the standard id keeps native child identity.
		["Go Muse standard keeps child keys", "opencode-go/muse-spark-1.3", undefined, undefined, undefined],
		["Go Muse 1.2 contributor sibling key", "opencode-go/muse-spark-1.2-contributor", undefined, undefined, P],
		["Go DeepSeek Pro Completions sibling key", "opencode-go/deepseek-v4-pro", undefined, undefined, P],
		["Go Luna sibling key", "opencode-go/gpt-6-luna", "explicit", "auto", "explicit:task"],
		["Luna keeps child keys", "openai-codex/gpt-6-luna", "explicit", "auto", undefined],
		["OpenAI keeps child keys", "openai/gpt-5.4", undefined, undefined, undefined],
		["unopted parent seeds the Go Luna family key", "opencode-go/gpt-6-luna", undefined, undefined, P, true],
		[
			"unopted explicit lineage reaches Go Luna",
			"opencode-go/gpt-6-luna",
			"explicit",
			undefined,
			"explicit:task",
			true,
		],
		[
			"unopted ineligible child keeps own identity",
			"openai-codex/gpt-6-luna",
			"explicit",
			undefined,
			undefined,
			true,
		],
	])(
		"%s without sharing child conversation or response state",
		// Rest-tuple params keep fn.length 0: Bun would otherwise treat a missing trailing column as a done callback.
		async (...[name, lane, parentCacheKey, parentTaskKey, expected, unopted]: LaneRow) => {
			const [provider, modelId] = lane.split("/") as [string, string];
			const h = await createHarness({
				keys: unopted ? [provider, "openai"] : [provider],
				online: provider === "muse-code" || provider === "opencode-go" ? [provider, modelId] : undefined,
				agentModel: unopted ? lane : undefined,
			});
			const model = h.find(provider, modelId);
			const parent = await h.createParent(
				"parent-provider-lineage",
				unopted ? h.find("openai", "gpt-5.4") : model,
				parentCacheKey,
				parentTaskKey,
			);
			for (const sibling of ["SiblingA", "SiblingB"]) await h.runTask(parent, sibling);
			const { requests } = h;
			expect(requests.map(request => [request.modelId, request.cacheKey, request.hadSiblingState])).toEqual([
				[modelId, expected, false],
				[modelId, expected, false],
			]);
			expectIsolatedChildren(requests, "parent-provider-lineage");
			if (model.api !== "openai-completions" && model.api !== "anthropic-messages") {
				expect(requests.map(request => request.wireKey)).toEqual(
					requests.map(request => expected ?? request.sessionId),
				);
			}
			if (provider === "openai" || provider === "openai-codex") {
				// A fork of an ineligible child keeps its original wire identity. A copy reopened as a top-level
				// session renders another head (tools, prompt), and that fold drops the inherited key before its
				// first request goes out.
				const originalKey = requests[0]!.sessionId;
				const { after, headers } = await h.forkAndReopen(h.childFor(originalKey));
				expect(after[0]?.wireKey).toBe(originalKey);
				expect(after.slice(1).map(request => request?.wireKey)).toEqual(
					after.slice(1).map(request => request?.sessionId),
				);
				expect(after.map(request => request?.sessionId)).not.toContain(originalKey);
				expect(headers.slice(1)).toEqual([undefined, undefined]);
			}
			if (name === "Muse provider-session fallback") {
				// A revived child uses its persisted task key, and its own id once that key is stripped.
				const child = h.childFor(requests[0]?.sessionId);
				const ref = registryRef(child);
				await child.sessionManager.setTaskPromptCacheKey("persisted:task");
				const restored = await revive(ref.id);
				await restored.prompt("Continue the review.");
				expect(requests.at(-1)).toMatchObject({ sessionId: restored.agent.sessionId, wireKey: "persisted:task" });
				await AgentLifecycleManager.global().park(ref.id);
				const records = Bun.JSONL.parse(await Bun.file(ref.sessionFile).text()) as Array<{
					type: string;
					taskPromptCacheKey?: string;
				}>;
				for (const record of records) if (record.type === "session") delete record.taskPromptCacheKey;
				await Bun.write(ref.sessionFile, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
				const stripped = await revive(ref.id);
				await stripped.prompt("Continue without inherited affinity.");
				expect(requests.at(-1)?.wireKey).toBe(stripped.agent.sessionId);
			}
		},
	);

	// Two independent parents pinning the explicit empty provider cache key must not derive a shared
	// ":task" family from it; each child keeps its own wire identity.
	it("explicit empty parent lineage keeps independent parents' children on their own wire identity", async () => {
		const h = await createHarness({ keys: ["opencode-go"], online: ["opencode-go", "gpt-6-luna"] });
		const model = h.find("opencode-go", "gpt-6-luna");
		for (const suffix of ["a", "b"]) {
			const parent = await h.createParent(`parent-lineage-${suffix}`, model, "");
			// The empty key survives the nullish fallbacks into the Task boundary verbatim.
			expect(parent.getPromptCacheKeyForModel(parent.agent.state.model)).toBe("");
			await h.runTask(parent, `sibling-${suffix}`);
		}
		expect(h.requests.map(request => request.cacheKey)).toEqual([undefined, undefined]);
		expect(h.requests[0]?.sessionId).not.toBe(h.requests[1]?.sessionId);
		expect(h.requests.map(request => request.sessionId)).not.toContain("parent-lineage-a");
		expect(h.requests.map(request => request.sessionId)).not.toContain("parent-lineage-b");
		expect(h.requests.map(request => request.wireKey)).toEqual(h.requests.map(request => request.sessionId));
	});

	// Children spawned on the parent's unopted openai lane: the executor stashes the parent-derived family
	// candidate session-scoped (no persisted header copy), and the opted opencode-go Luna lane is available
	// for runtime switches.
	async function createUnoptedHarness() {
		const h = await createHarness({ keys: ["openai", "opencode-go"], online: ["opencode-go", "gpt-6-luna"] });
		const optedModel = h.find("opencode-go", "gpt-6-luna");
		const parent = await h.createParent("parent-lineage", h.find("openai", "gpt-5.4"));
		const spawnChild = async (name: string) => {
			await h.runTask(parent, name);
			return h.childFor(h.requests.at(-1)?.sessionId);
		};
		return { ...h, optedModel, spawnChild };
	}

	// The per-request policy gate decides whether a request uses the seeded candidate: a child that starts
	// unopted and later switches to an opted Go lane (retry fallback) must find it at the first opted
	// request, while explicit session keys keep priority and an empty parent lineage derives nothing.
	it("shares the family key across siblings after an initially unopted child switches to an opted lane", async () => {
		const h = await createUnoptedHarness();
		const { requests, optedModel } = h;
		const childA = await h.spawnChild("SiblingA");
		const childB = await h.spawnChild("SiblingB");
		expect(requests.map(request => request.cacheKey)).toEqual([undefined, undefined]);
		expect(requests.map(request => request.wireKey)).toEqual([requests[0]?.sessionId, requests[1]?.sessionId]);
		expectIsolatedChildren(requests, "parent-lineage");

		for (const child of [childA, childB]) {
			child.agent.setModel(optedModel);
			await child.agent.prompt("Continue on the fallback lane.");
		}
		const switched = requests.slice(2);
		expect(switched.map(request => [request.cacheKey, request.wireKey])).toEqual([
			[FAMILY, FAMILY],
			[FAMILY, FAMILY],
		]);
		expect(switched.map(request => request.sessionId)).toEqual([requests[0]?.sessionId, requests[1]?.sessionId]);
		expectIsolatedChildren(switched, "parent-lineage");

		childA.agent.promptCacheKey = "explicit-child";
		await childA.agent.prompt("Explicit key still wins after the switch.");
		expect(requests[4]).toMatchObject({ cacheKey: "explicit-child", wireKey: "explicit-child" });

		const emptyParent = await h.createParent("parent-lineage-empty", h.find("openai", "gpt-5.4"), "");
		expect(emptyParent.getPromptCacheKeyForModel(emptyParent.agent.state.model)).toBe("");
		await h.runTask(emptyParent, "SiblingC");
		const childC = h.childFor(requests[5]?.sessionId);
		expect(requests[5]?.sessionId).not.toBe("parent-lineage-empty");
		childC.agent.setModel(optedModel);
		await childC.agent.prompt("Continue on the fallback lane.");
		for (const request of requests.slice(5)) {
			expect(request.cacheKey).toBeUndefined();
			expect(request.wireKey).toBe(childC.agent.sessionId);
		}
		expect(requests).toHaveLength(7);
	});

	it.each([
		["muse-code/muse-spark-1.3-contributor", "openai-codex", "gpt-6-luna", undefined],
		["openai-codex/gpt-6-luna", "muse-code", "muse-spark-1.3-contributor", "parent:task"],
	] as const)(
		"gates the authenticated fallback after deferred %s selection",
		async (requested, provider, modelId, expected) => {
			const h = await createHarness({ keys: [provider] });
			const session = await h.createSession({
				// The registry the SDK would build itself (no discovery fetch), over an in-memory cache.
				modelRegistry: new ModelRegistry(h.authStorage, h.directory.join("models.yml"), {
					settings: h.settings,
					cacheDbPath: ":memory:",
				}),
				modelPattern: requested,
				modelPatternParentFallback: `${provider}/${modelId}`,
				taskPromptCacheKey: "parent:task",
				sessionManager: SessionManager.inMemory(h.directory.path()),
				toolNames: [],
			});
			await session.agent.prompt("Review the change.");
			expect(h.requests.map(request => [request.provider, request.modelId, request.cacheKey])).toEqual([
				[provider, modelId, expected],
			]);
		},
	);

	it.each(["muse-spark-1.3-contributor", "muse-wonder-full-1.0-contributor"])(
		"rechecks %s while explicit session and request keys win",
		async modelId => {
			const h = await createHarness({ keys: ["muse-code", "openai-codex"], online: ["muse-code", modelId] });
			const muse = h.find("muse-code", modelId);
			const luna = getBundledModel("openai-codex", "gpt-6-luna");
			const session = await h.createSession({
				modelPattern: `muse-code/${modelId}`,
				providerSessionId: "child-conversation",
				providerPromptCacheKey: "configured-child",
				taskPromptCacheKey: "parent:task",
				sessionManager: SessionManager.inMemory(h.directory.path()),
				toolNames: [],
			});
			const { agent } = session;
			await agent.prompt("Review first.");
			agent.setModel(luna);
			await agent.prompt("Review second.");
			agent.promptCacheKey = undefined;
			await agent.prompt("Review third.");
			agent.setModel(muse);
			await agent.prompt("Review fourth.");
			await (await agent.streamFn(luna, { messages: [] }, { sessionId: "fallback-conversation" })).result();
			agent.promptCacheKey = "explicit-child";
			agent.setModel(luna);
			await agent.prompt("Review fifth.");
			const explicit = await agent.streamFn(
				luna,
				{ messages: [] },
				{ sessionId: "request-conversation", promptCacheKey: "explicit-request" },
			);
			await explicit.result();
			// [provider, promptCacheKey option, wire key, session id] per request.
			expect(
				h.requests.map(request => [request.provider, request.cacheKey, request.wireKey, request.sessionId]),
			).toEqual([
				["muse-code", "configured-child", "configured-child", "child-conversation"],
				["openai-codex", "configured-child", "configured-child", "child-conversation"],
				["openai-codex", undefined, "child-conversation", "child-conversation"],
				["muse-code", "parent:task", "parent:task", "child-conversation"],
				["openai-codex", undefined, "fallback-conversation", "fallback-conversation"],
				["openai-codex", "explicit-child", "explicit-child", "child-conversation"],
				["openai-codex", "explicit-request", "explicit-request", "request-conversation"],
			]);
		},
	);

	// Thread C: switching an unopted-start child to the opted lane must promote the stash into the
	// persisted header at the first eligible request, because fork() drops the stash and reopen can
	// only reconstruct from disk.
	it("keeps the family key across fork and reopen after an unopted child switches to the opted lane", async () => {
		const h = await createUnoptedHarness();
		const child = await h.spawnChild("SiblingA");
		child.agent.setModel(h.optedModel);
		await child.prompt("Continue on the fallback lane.");
		expect(h.requests[1]).toMatchObject({ cacheKey: FAMILY, wireKey: FAMILY });

		const { after, headers } = await h.forkAndReopen(child, h.optedModel);
		expect(after.map(request => [request?.cacheKey, request?.wireKey])).toEqual([
			[FAMILY, FAMILY],
			[FAMILY, FAMILY],
			[FAMILY, FAMILY],
		]);
		expect(headers).toEqual([FAMILY, FAMILY, FAMILY]);
	});

	// Thread D: the stash is scoped to the conversation that minted it. A committed switch to a
	// different session file drops it; a rolled-back switch and a same-file reload keep it.
	it("does not leak the stashed family key across a switch to a different session", async () => {
		const h = await createUnoptedHarness();
		const { requests, optedModel } = h;
		const child = await h.spawnChild("SiblingA");
		const childFile = child.sessionManager.getSessionFile();
		if (!childFile) throw new Error("Expected a persisted Task child");

		// A different session at a different cwd with no task key, so onCwdChange can drive both outcomes.
		const altCwd = h.directory.join("alt");
		fs.mkdirSync(altCwd, { recursive: true });
		const alt = await h.createSession({
			cwd: altCwd,
			model: optedModel,
			sessionManager: SessionManager.create(altCwd, altCwd),
		});
		await alt.prompt("Warm the alternate session.");
		const altFile = alt.sessionManager.getSessionFile();
		if (!altFile) throw new Error("Expected a persisted alternate session");
		// Release the file so the switched child can claim it. Closing only the manager keeps
		// the alternate session alive: disposing a main session tears down the global agent
		// lifecycle, which disposes the adopted Task child under test.
		await alt.sessionManager.close();

		expect(await child.switchSession(altFile, { onCwdChange: async () => false })).toBe(false);
		expect(child.sessionManager.getSessionFile()).toBe(childFile);
		expect(await child.switchSession(childFile)).toBe(true);
		child.agent.setModel(optedModel);
		await child.prompt("Continue after the reload.");
		expect(requests.at(-1)).toMatchObject({ cacheKey: FAMILY, wireKey: FAMILY });

		expect(await child.switchSession(altFile, { onCwdChange: async () => true })).toBe(true);
		expect(child.sessionManager.getSessionFile()).toBe(altFile);
		child.agent.setModel(optedModel);
		await child.prompt("Review the alternate session.");
		expect(requests.at(-1)?.cacheKey).toBeUndefined();
		expect(requests.at(-1)?.wireKey).toBe(requests.at(-1)?.sessionId);
	});

	// Thread F: a successful moveTo relocates the conversation, so the first opted request afterwards
	// stays child-scoped; a move that rolls back internally never moved, so the stash keeps feeding it.
	it("drops the stashed family key after a successful moveTo but keeps it across a rolled-back move", async () => {
		const h = await createUnoptedHarness();
		const { requests, optedModel, directory } = h;
		const movedChild = await h.spawnChild("SiblingA");
		const rolledChild = await h.spawnChild("SiblingB");
		expect(movedChild.sessionManager.getTaskSiblingCandidate()).toBe(FAMILY);
		expect(rolledChild.sessionManager.getTaskSiblingCandidate()).toBe(FAMILY);

		const movedFile = movedChild.sessionManager.getSessionFile();
		if (!movedFile) throw new Error("Expected a persisted Task child");
		const movedCwd = directory.join("moved-cwd");
		fs.mkdirSync(movedCwd, { recursive: true });
		await movedChild.sessionManager.moveTo(movedCwd, directory.join("moved-sessions"));
		expect(fs.existsSync(movedFile)).toBe(false);
		movedChild.agent.setModel(optedModel);
		await movedChild.prompt("Continue after the move.");
		expect(requests.at(-1)?.cacheKey).toBeUndefined();
		expect(requests.at(-1)?.wireKey).toBe(requests.at(-1)?.sessionId);
		expect(movedChild.sessionManager.getTaskSiblingCandidate()).toBeUndefined();

		// The session file renames into the destination, the artifacts rename is denied, and moveTo
		// renames the session file back before rethrowing.
		const rolledFile = rolledChild.sessionManager.getSessionFile();
		if (!rolledFile) throw new Error("Expected a persisted Task child");
		const rolledArtifacts = rolledFile.slice(0, -".jsonl".length);
		fs.mkdirSync(rolledArtifacts, { recursive: true });
		const rolledCwd = directory.join("rolled-cwd");
		fs.mkdirSync(rolledCwd, { recursive: true });
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (from.toString() === rolledArtifacts) {
				throw Object.assign(new Error("artifact move denied"), { code: "EACCES" });
			}
			return rename(from, to);
		});
		await expect(rolledChild.sessionManager.moveTo(rolledCwd, directory.join("rolled-sessions"))).rejects.toThrow(
			"artifact move denied",
		);
		renameSpy.mockRestore();
		expect(rolledChild.sessionManager.getSessionFile()).toBe(rolledFile);
		expect(rolledChild.sessionManager.getTaskSiblingCandidate()).toBe(FAMILY);
		rolledChild.agent.setModel(optedModel);
		await rolledChild.prompt("Continue after the rolled-back move.");
		expect(requests.at(-1)).toMatchObject({ cacheKey: FAMILY, wireKey: FAMILY });
	});

	// Thread H: when the workspace step after a completed move fails, the caller undoes it with
	// rollbackMove(snapshot); the forward move already dropped the stash, so the snapshot must restore it.
	it("keeps the stashed family key when a caller rolls back a completed moveTo", async () => {
		const h = await createUnoptedHarness();
		const child = await h.spawnChild("SiblingA");
		const childFile = child.sessionManager.getSessionFile();
		const previousState = child.sessionManager.captureState();
		const movedCwd = h.directory.join("moved-cwd");
		fs.mkdirSync(movedCwd, { recursive: true });
		await child.sessionManager.moveTo(movedCwd, h.directory.join("moved-sessions"));
		expect(child.sessionManager.getSessionFile()).not.toBe(childFile);
		expect(child.sessionManager.getTaskSiblingCandidate()).toBeUndefined();

		await child.sessionManager.rollbackMove(previousState);
		expect(child.sessionManager.getSessionFile()).toBe(childFile);
		expect(child.sessionManager.getTaskSiblingCandidate()).toBe(FAMILY);
		child.agent.setModel(h.optedModel);
		await child.prompt("Continue after the rolled-back move.");
		expect(h.requests.at(-1)).toMatchObject({ cacheKey: FAMILY, wireKey: FAMILY });
	});

	// Warm revival rebuilds the SessionManager from the spawn-time spec, so a still-pending (stash-only)
	// candidate must be captured at park and restored on revive for a later opted fallback to find it.
	it("carries the pending family key across park and revive before the first eligible request", async () => {
		const h = await createUnoptedHarness();
		const child = await h.spawnChild("SiblingA");
		expect(h.requests).toHaveLength(1);
		expect(h.requests[0]?.cacheKey).toBeUndefined();
		expect(h.requests[0]?.wireKey).toBe(h.requests[0]?.sessionId);
		expect(child.sessionManager.getHeader()?.taskPromptCacheKey).toBeUndefined();
		expect(child.sessionManager.getTaskSiblingCandidate()).toBe(FAMILY);

		const revived = await revive(registryRef(child).id);
		expect(revived.sessionManager.getHeader()?.taskPromptCacheKey).toBeUndefined();
		revived.agent.setModel(h.optedModel);
		await revived.prompt("Continue on the fallback lane after revival.");
		expect(h.requests[1]).toMatchObject({ cacheKey: FAMILY, wireKey: FAMILY });
		expect(revived.sessionManager.getHeader()?.taskPromptCacheKey).toBe(FAMILY);
		expect(revived.sessionManager.getTaskSiblingCandidate()).toBe(FAMILY);
	});
});

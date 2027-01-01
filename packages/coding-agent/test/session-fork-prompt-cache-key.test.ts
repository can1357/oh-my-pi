import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { credentialPinHash } from "@oh-my-pi/pi-coding-agent/session/credential-pin";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockResponsesWire, mockSessionStream } from "./helpers/Ucodingagen10";
import { isolateAnthropicEnv, mintOAuthCredential } from "../../ai/test/helpers/tai9";
import { useSessionHarness } from "./helpers/agent-session-9";
import { codexResponseEvents, createCodexTestModel, createCodexTestToken } from "../../ai/test/helpers/tai5";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => {
	vi.restoreAllMocks();
});

const OPENAI_TEST_MODEL = getBundledModel("openai", "gpt-4o-mini");
const PARENT_ID = "parent-cache-session";

/** Writes a header-only parent session and forks it. */
async function forkFixture(tempDir: TempDir) {
	const cwd = tempDir.join("project");
	await fs.mkdir(cwd, { recursive: true });
	const sourceFile = tempDir.join("source-sessions", `${PARENT_ID}.jsonl`);
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: PARENT_ID,
		timestamp: new Date().toISOString(),
		cwd,
	};
	await Bun.write(sourceFile, `${JSON.stringify(header)}\n`);
	const forkSessionDir = tempDir.join("forked-sessions");
	await fs.mkdir(forkSessionDir, { recursive: true });
	const manager = await SessionManager.forkFrom(sourceFile, cwd, forkSessionDir);
	expect(manager.getHeader()?.parentSession).toBe(PARENT_ID);
	return { cwd, manager };
}

/** Reopen a journal whose first write must move to a sibling file. */
async function openContended(seed: SessionManager) {
	await seed.ensureOnDisk();
	const original = seed.getSessionId();
	const file = seed.getSessionFile()!;
	const cwd = seed.getCwd();
	await seed.close();
	const storage = new FileSessionStorage();
	const claim = storage.claimSession.bind(storage);
	vi.spyOn(storage, "claimSession").mockImplementation((id, path, options) =>
		id === original ? null : claim(id, path, options),
	);
	return SessionManager.open(file, cwd, storage, { suppressBreadcrumb: true });
}

async function withSession(
	tempDir: TempDir,
	options: CreateAgentSessionOptions,
	check: (session: AgentSession) => void | Promise<void>,
): Promise<void> {
	const authStorage = await AuthStorage.create(tempDir.join("sdk-auth.db"));
	authStorage.keys.setRuntime("openai", "test-key");
	const cwd = options.cwd ?? tempDir.path();
	const isFork = options.sessionManager?.getHeader()?.parentSession !== undefined;
	let session: AgentSession | undefined;
	try {
		({ session } = await createAgentSession({
			...options,
			cwd,
			agentDir: tempDir.path(),
			authStorage,
			model: isFork ? options.model : (options.model ?? OPENAI_TEST_MODEL),
			settings: Settings.isolated({ "marketplace.autoUpdate": "off" }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			enableMCP: false,
			enableLsp: false,
		}));
		await check(session);
	} finally {
		await session?.dispose();
		authStorage.close();
	}
}

describe("account affinity on a session file move", () => {
	isolateAnthropicEnv();

	it.each([true, false])("keeps the chosen account over the journal pin (startup move: %p)", async early => {
		await using kit = new LeanSessionKit("omp-moved-account-");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		const auth = kit.authStorage;
		const expires = Date.now() + 3_600_000;
		const a = mintOAuthCredential("a", expires);
		await auth.credentials.set("anthropic", [a, mintOAuthCredential("b", expires)]);
		const seed = SessionManager.create(kit.dir.path(), kit.dir.path());
		const original = seed.getSessionId();
		seed.appendModelChange(`anthropic/${model.id}`);
		seed.appendCredentialPin("anthropic", credentialPinHash("anthropic", a)!);
		const manager = await openContended(seed);
		const b = auth.oauth.accounts("anthropic", original).find(account => account.accountId === "account-b")!;
		const requests: [string | undefined, string | undefined][] = [];
		mockSessionStream("ok", async (_model, _context, options) => {
			requests.push([options?.sessionId, await resolveApiKeyOnce(options?.apiKey)]);
		});
		if (early) expect(auth.sessions.pin("anthropic", original, b.credentialId)).toBe(true);
		const session = await kit.start({
			model,
			sessionManager: manager,
			additionalDirectories: early ? [kit.dir.join("extra")] : undefined,
		});
		if (early) {
			expect(manager.getSessionId()).not.toBe(original);
		} else {
			expect(manager.getSessionId()).toBe(original);
			expect(session.pinCurrentProviderOAuthAccount(b.credentialId)).toBe(true);
		}
		await session.prompt("First request");
		await session.prompt("Next request");
		const sibling = manager.getSessionId();
		expect(sibling).not.toBe(original);
		expect(requests).toEqual([
			[sibling, "access-b"],
			[sibling, "access-b"],
		]);
		expect(session.unpinCurrentProviderOAuthAccount()).toBe(true);
	});
});

describe("Mnemopi retention on a session file move", () => {
	const harness = useSessionHarness();

	it.each(["loaded", "unread", "in flight", "late start"])("retains only new turns (cursor: %s)", async phase => {
		await Promise.all([loadMnemopi(), loadMnemopiCore()]);
		const dir = harness.dir.path();
		const seed = SessionManager.create(dir, dir);
		const original = seed.getSessionId();
		seed.appendMessage({ role: "user", content: "turn 1", timestamp: Date.now() });
		const manager = await openContended(seed);
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.dbPath": harness.dir.join("bank.db"),
			"mnemopi.scoping": "global",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.retainEveryNTurns": 1,
		});
		const { session } = harness.create({ sessionManager: manager, settings });
		if (phase === "late start") manager.appendCustomEntry("session_activation");
		const state = new MnemopiSessionState({
			sessionId: session.sessionId,
			session,
			config: loadMnemopiConfig(settings, dir),
		});
		setMnemopiSessionState(session, state);
		await state.memory.remember("[role: user]\nturn 1", {
			source: "coding-agent-transcript",
			metadata: { session_id: original, retained_through_user_turn: 1 },
			extract: false,
		});
		if (phase === "loaded") await state.maybeRetainOnAgentEnd([]);
		const pending = phase === "in flight" ? state.maybeRetainOnAgentEnd([]) : undefined;
		manager.appendMessage({ role: "user", content: "turn 2", timestamp: Date.now() });
		await pending;
		await state.maybeRetainOnAgentEnd([]);
		await state.forceRetainCurrentSession({ extract: false });
		const sibling = manager.getSessionId();
		expect(sibling).not.toBe(original);
		const rows = await state.memory.retentionCursorRows(sibling);
		expect(rows.map(row => row.content.match(/turn \d+/g))).toEqual([["turn 2"]]);
	});
});

describe("provider prompt-cache key session affinity", () => {
	it("parses --prompt-cache-key separately from provider session id and prompt text", () => {
		const parsed = parseArgs(["--provider-session-id", "lineage", "--prompt-cache-key", "affinity", "hello"]);
		expect(parsed.providerSessionId).toBe("lineage");
		expect(parsed.providerPromptCacheKey).toBe("affinity");
		expect(parsed.messages).toEqual(["hello"]);
		expect(parsed.unrecognizedFlags).toEqual([]);
	});

	it("creates an agent whose prompt-cache key can differ from provider request lineage", async () => {
		using tempDir = TempDir.createSync("omp-prompt-cache-sdk-");
		const options = {
			providerSessionId: "provider-lineage",
			providerPromptCacheKey: "cache-affinity",
			sessionManager: SessionManager.inMemory(tempDir.path()),
		};
		await withSession(tempDir, options, session => {
			expect(session.agent.sessionId).toBe("provider-lineage");
			expect(session.agent.promptCacheKey).toBe("cache-affinity");
		});
	});

	it("routes Codex in-place forks and reopened branches under Main without sharing its response chain", async () => {
		const handshakes: Headers[] = [];
		const requests: {
			prompt_cache_key?: string;
			previous_response_id?: string;
			client_metadata: { session_id: string };
			input: { type?: string }[];
		}[] = [];
		await using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request, server) {
				if (server.upgrade(request)) {
					handshakes.push(request.headers);
					return;
				}
				return new Response("Expected WebSocket", { status: 400 });
			},
			websocket: {
				message(socket, raw) {
					const request: (typeof requests)[number] = JSON.parse(raw.toString());
					requests.push(request);
					const events = codexResponseEvents({ text: "OK", responseId: `resp_${requests.length}` });
					if (request.input.at(-1)?.type === "compaction_trigger") {
						const item = { type: "compaction", encrypted_content: "compacted" };
						events.splice(0, events.length - 1, { type: "response.output_item.done", item });
					}
					for (const event of events) socket.send(JSON.stringify(event));
				},
			},
		});
		await using kit = new LeanSessionKit();
		const cwd = kit.dir.path();
		const model = createCodexTestModel(server.url.origin, {
			id: "gpt-6.3-astra",
			remoteCompaction: { enabled: true, v2StreamingEnabled: true },
		});
		const token = createCodexTestToken();
		kit.authStorage.keys.setRuntime(model.provider, token);
		const find = kit.modelRegistry.find.bind(kit.modelRegistry);
		vi.spyOn(kit.modelRegistry, "find").mockImplementation((provider, id) =>
			provider === model.provider && id === model.id ? model : find(provider, id),
		);
		const options = { suppressBreadcrumb: true };
		const manager = SessionManager.create(cwd, cwd);
		const main = await kit.start({ model, sessionManager: manager, getApiKey: () => token });
		const root = main.sessionId;
		await main.prompt("Main");
		await manager.flush();
		const source = manager.getSessionFile()!;
		expect(await main.fork()).toBe(true);
		const split = await SessionManager.forkFrom(source, cwd, cwd, undefined, options);
		for (const sessionManager of [manager, split]) {
			// Terminal splits forward the parent's key explicitly alongside --model and --thinking.
			const session =
				sessionManager === manager
					? main
					: await kit.start({ model, providerPromptCacheKey: root, sessionManager, getApiKey: () => token });
			expect(session.model?.baseUrl).toBe(model.baseUrl);
			expect(session.sessionId).not.toBe(root);
			await session.prompt("Continue fork");
			expect(handshakes.at(-1)?.get("session-id")).toBe(root);
			expect(handshakes.at(-1)?.get("x-client-request-id")).toBe(session.sessionId);
			expect(requests.at(-1)).toMatchObject({
				prompt_cache_key: root,
				client_metadata: { session_id: session.sessionId },
			});
			expect(requests.at(-1)?.previous_response_id).toBeUndefined();
			const previous = `resp_${requests.length}`;
			await session.prompt("Follow-up");
			expect(requests.at(-1)?.previous_response_id).toBe(previous);
			await session.dispose();
		}
		expect(handshakes).toHaveLength(3);
		const file = split.getSessionFile()!;
		const reopened = await SessionManager.open(file, cwd, undefined, options);
		const resumed = await kit.start({ model: undefined, sessionManager: reopened, getApiKey: () => token });
		expect(resumed.model?.baseUrl).toBe(model.baseUrl);
		await resumed.prompt("Resume fork");
		expect(handshakes).toHaveLength(4);
		expect(handshakes.at(-1)?.get("session-id")).toBe(root);
		expect(handshakes.at(-1)?.get("x-client-request-id")).toBe(reopened.getSessionId());
		await resumed.dispose();

		const pinned = await kit.start({
			model: undefined,
			sessionManager: await SessionManager.open(file, cwd, undefined, options),
			providerSessionId: "pinned",
			getApiKey: () => token,
		});
		await pinned.prompt("Pinned fork");
		expect(handshakes).toHaveLength(5);
		expect(handshakes.at(-1)?.get("session-id")).toBe("pinned");
		expect(handshakes.at(-1)?.get("x-client-request-id")).toBe("pinned");
		expect(requests.at(-1)?.prompt_cache_key).toBe(root);
		await pinned.dispose();

		const memory = SessionManager.inMemory(cwd);
		const ephemeral = await kit.start({
			model,
			sessionManager: memory,
			settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
			getApiKey: () => token,
		});
		const parent = ephemeral.sessionId;
		await ephemeral.prompt("In memory");
		expect(await ephemeral.fork(memory.getLeafId()!)).toBe(true);
		await ephemeral.prompt("Continue in memory");
		expect(ephemeral.sessionId).not.toBe(parent);
		expect(handshakes.at(-1)?.get("session-id")).toBe(parent);
		expect(handshakes.at(-1)?.get("x-client-request-id")).toBe(ephemeral.sessionId);
		expect(requests.at(-1)?.prompt_cache_key).toBe(parent);

		// Compaction reuses the fork's socket; another route would close it and miss the cache.
		const opened = handshakes.length;
		await ephemeral.compact();
		expect(requests.at(-1)?.input.at(-1)?.type).toBe("compaction_trigger");
		expect(requests.at(-1)?.prompt_cache_key).toBe(parent);
		expect(handshakes).toHaveLength(opened);
	});

	it.each([true, false])("does not revive a fork key on a move (write during SDK startup: %p)", async early => {
		await using kit = new LeanSessionKit("omp-moved-fork-", { keys: ["openai"] });
		const { cwd, manager: seed } = await forkFixture(kit.dir);
		seed.appendModelChange("openai/gpt-4o-mini");
		const fork = seed.getSessionId();
		const manager = await openContended(seed);
		const requests: [unknown, string | undefined][] = [];
		mockResponsesWire("ok", ({ key, options }) => requests.push([key, options?.sessionId]));
		// The explicit model opts out of the ancestor's key. A tier write moves the file before subscription.
		const session = await kit.start({
			cwd,
			sessionManager: manager,
			model: OPENAI_TEST_MODEL,
			openAIServiceTier: early ? null : undefined,
		});
		if (!early) manager.appendCustomEntry("session_activation");
		const sibling = manager.getSessionId();
		expect(sibling).not.toBe(fork);
		await session.prompt("Continue");
		expect(requests).toEqual([[fork, sibling]]);
		const siblingFile = manager.getSessionFile()!;
		await session.dispose();
		const reopened = await SessionManager.open(siblingFile, cwd, undefined, { suppressBreadcrumb: true });
		try {
			expect(reopened.getHeader()?.providerPromptCacheKey).toBe(fork);
		} finally {
			await reopened.close();
		}
	});

	it("initializes a full fork with child request lineage and parent prompt-cache affinity", async () => {
		using tempDir = TempDir.createSync("omp-prompt-cache-fork-");
		const { cwd, manager } = await forkFixture(tempDir);
		await withSession(tempDir, { cwd, sessionManager: manager }, session => {
			expect(manager.getSessionId()).not.toBe(PARENT_ID);
			expect(session.agent.sessionId).toBe(manager.getSessionId());
			expect(session.agent.promptCacheKey).toBe(PARENT_ID);
		});
	});

	it.each<[string, CreateAgentSessionOptions]>([
		["model", { model: OPENAI_TEST_MODEL }],
		["thinking", { thinkingLevel: ThinkingLevel.High }],
		["system", { customSystemPrompt: "Use a different provider prompt." }],
		["tools", { toolNames: ["read"] }],
		["yield", { requireYieldTool: true }],
	])("does not auto-inherit parent prompt-cache affinity when fork startup changes %s", async (_name, extra) => {
		using tempDir = TempDir.createSync("omp-prompt-cache-fork-");
		const { cwd, manager } = await forkFixture(tempDir);
		await withSession(tempDir, { ...extra, cwd, sessionManager: manager }, session => {
			expect(session.agent.promptCacheKey).toBeUndefined();
		});
	});

	it("does not pre-pin parent prompt-cache affinity when a scoped model selects the startup route", async () => {
		using tempDir = TempDir.createSync("omp-prompt-cache-scoped-model-");
		const { cwd, manager } = await forkFixture(tempDir);
		const authStorage = await AuthStorage.create(tempDir.join("scoped-auth.db"));
		authStorage.keys.setRuntime(OPENAI_TEST_MODEL.provider, "test-key");
		try {
			const options = await buildSessionOptions(
				parseArgs(["--cwd", cwd, "--models", `${OPENAI_TEST_MODEL.provider}/${OPENAI_TEST_MODEL.id}`]),
				[{ model: OPENAI_TEST_MODEL, explicitThinkingLevel: false }],
				manager,
				new ModelRegistry(authStorage, tempDir.join("models.yml")),
				Settings.isolated({ "marketplace.autoUpdate": "off" }),
			);
			expect(options.model).toBe(OPENAI_TEST_MODEL);
			expect(options.providerPromptCacheKey).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	it("does not pre-pin parent prompt-cache affinity when --output-schema adds the yield tool", async () => {
		using tempDir = TempDir.createSync("omp-prompt-cache-output-schema-");
		const { cwd, manager } = await forkFixture(tempDir);
		const authStorage = await AuthStorage.create(tempDir.join("schema-auth.db"));
		try {
			const options = await buildSessionOptions(
				parseArgs(["--cwd", cwd]),
				[],
				manager,
				new ModelRegistry(authStorage, tempDir.join("models.yml")),
				Settings.isolated({ "marketplace.autoUpdate": "off" }),
				undefined,
				undefined,
				{ type: "object" },
			);
			expect(options.providerPromptCacheKey).toBeUndefined();
		} finally {
			authStorage.close();
		}
	});

	it("keeps the parent prompt-cache key across a forced rebuild that reproduces the wire bytes", async () => {
		using tempDir = TempDir.createSync("omp-prompt-cache-fork-rebuild-");
		const { cwd, manager } = await forkFixture(tempDir);
		await withSession(tempDir, { cwd, sessionManager: manager }, async session => {
			expect(session.agent.promptCacheKey).toBe(PARENT_ID);
			// The first apply records the applied signature; the second is the rebuild under test.
			for (let rebuild = 0; rebuild < 2; rebuild++) {
				await session.proposeHeadRefresh();
			}
			expect(session.agent.promptCacheKey).toBe(PARENT_ID);
			expect(manager.getHeader()?.providerPromptCacheKey).toBe(PARENT_ID);
		});
	});

	it("drops the parent prompt-cache key from the header once a request after a model switch diverges the prefix", async () => {
		using tempDir = TempDir.createSync("omp-prompt-cache-fork-diverge-");
		const { cwd, manager } = await forkFixture(tempDir);
		mockSessionStream("ok");
		await withSession(tempDir, { cwd, sessionManager: manager }, async session => {
			expect(manager.getHeader()?.providerPromptCacheKey).toBe(PARENT_ID);
			await session.setModel(getBundledModel("openai", "gpt-4o"));
			// The switch is only committed by the next model call; until then it can still be undone.
			expect(manager.getHeader()?.providerPromptCacheKey).toBe(PARENT_ID);
			await session.prompt("next");
			expect(session.agent.promptCacheKey).toBeUndefined();
			expect(manager.getHeader()?.providerPromptCacheKey).toBeUndefined();
		});
	});
});

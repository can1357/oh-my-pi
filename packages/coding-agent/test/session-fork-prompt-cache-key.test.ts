import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSessionStream } from "./helpers/Ucodingagen10";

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

async function withSession(
	tempDir: TempDir,
	options: CreateAgentSessionOptions,
	check: (session: AgentSession) => void | Promise<void>,
): Promise<void> {
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("openai", "test-key");
	const cwd = options.cwd ?? tempDir.path();
	const isFork = options.sessionManager?.getHeader()?.parentSession !== undefined;
	const settings = Settings.isolated({ "marketplace.autoUpdate": "off" });
	let session: AgentSession | undefined;
	try {
		({ session } = await createAgentSession({
			...options,
			cwd,
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml"), {
				settings,
				cacheDbPath: ":memory:",
			}),
			model: isFork ? options.model : (options.model ?? OPENAI_TEST_MODEL),
			settings,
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
		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime(OPENAI_TEST_MODEL.provider, "test-key");
		try {
			const options = await buildSessionOptions(
				parseArgs(["--cwd", cwd, "--models", `${OPENAI_TEST_MODEL.provider}/${OPENAI_TEST_MODEL.id}`]),
				[{ model: OPENAI_TEST_MODEL, explicitThinkingLevel: false }],
				manager,
				new ModelRegistry(authStorage, tempDir.join("models.yml"), { cacheDbPath: ":memory:" }),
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
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const options = await buildSessionOptions(
				parseArgs(["--cwd", cwd]),
				[],
				manager,
				new ModelRegistry(authStorage, tempDir.join("models.yml"), { cacheDbPath: ":memory:" }),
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

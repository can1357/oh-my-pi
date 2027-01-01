import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const PRIMARY = "anthropic/claude-sonnet-4-5";
const FALLBACK = { fallback: { from: PRIMARY, trigger: "request-error" as const } };

describe("fallback-only thinking entries", () => {
	let tempDirHandle: TempDir | undefined;
	let tempDir: string;
	const authStoragesToClose: AuthStorage[] = [];

	afterEach(() => {
		for (const authStorage of authStoragesToClose) authStorage.close();
		authStoragesToClose.length = 0;
		resetSettingsForTest();
		AgentStorage.close();
		tempDirHandle?.removeSync();
		tempDirHandle = undefined;
	});

	function freshDir(): void {
		tempDirHandle?.removeSync();
		tempDirHandle = TempDir.createSync("@pi-fallback-thinking-");
		tempDir = tempDirHandle.path();
	}

	function autoSettings(): Settings {
		return Settings.isolated({
			defaultThinkingLevel: AUTO_THINKING,
			modelRoles: { default: PRIMARY },
		});
	}

	function sessionOptions(sessionManager: SessionManager, settings: Settings = autoSettings()) {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "test-key");
		return {
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
				settings: Settings.isolated(),
			}),
			sessionManager,
			settings,
			disableExtensionDiscovery: true,
			extensions: [],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		};
	}

	/** Primary model, then one or two retry-fallback hops, with no earlier thinking entry. */
	function fallbackOnlyTranscript(options?: {
		secondHop?: boolean;
		/** Chosen after the first hop and, when set, before a second hop. */
		userPick?: Effort;
	}): SessionManager {
		const sessionManager = SessionManager.inMemory(tempDir);
		sessionManager.appendModelChange(PRIMARY);
		sessionManager.appendModelChange("openai-codex/gpt-5.6-sol", EPHEMERAL_MODEL_CHANGE_ROLE, FALLBACK);
		sessionManager.appendThinkingLevelChange(Effort.XHigh, Effort.XHigh);
		if (options?.userPick) sessionManager.appendThinkingLevelChange(options.userPick, options.userPick);
		if (options?.secondHop) {
			sessionManager.appendModelChange("openai/gpt-4o-mini", EPHEMERAL_MODEL_CHANGE_ROLE, FALLBACK);
			sessionManager.appendThinkingLevelChange(Effort.Max, Effort.Max);
		}
		sessionManager.appendMessage({ role: "user", content: "continue", timestamp: Date.now() });
		return sessionManager;
	}

	async function writeTranscript(sessionManager: SessionManager): Promise<string> {
		const file = path.join(tempDir, `saved-${Snowflake.next()}.jsonl`);
		const timestamp = "2026-06-01T00:00:00.000Z";
		const header = sessionManager.getHeader();
		if (!header) throw new Error("Expected a session header");
		const records = [
			{ ...header, timestamp, cwd: tempDir },
			...sessionManager.getEntries().map(entry => ({ ...entry, timestamp })),
		];
		await Bun.write(file, `${records.map(record => JSON.stringify(record)).join("\n")}\n`);
		return file;
	}

	test("resumes the configured default when the only thinking entry is a fallback hop", async () => {
		freshDir();
		const sessionManager = fallbackOnlyTranscript();
		const context = sessionManager.buildSessionContext();
		expect(context.thinkingLevel).toBe("off");
		expect(context.configuredThinkingLevel).toBeUndefined();

		const { session } = await createAgentSession(sessionOptions(sessionManager));
		try {
			expect(session.model?.id).toBe("claude-sonnet-4-5");
			expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		} finally {
			await session.dispose();
		}
	});

	test("a later fallback hop does not keep the first hop's level when nothing preceded them", async () => {
		freshDir();
		const sessionManager = fallbackOnlyTranscript({ secondHop: true });
		const context = sessionManager.buildSessionContext();
		expect(context.thinkingLevel).toBe("off");
		expect(context.configuredThinkingLevel).toBeUndefined();

		const { session } = await createAgentSession(sessionOptions(sessionManager));
		try {
			expect(session.model?.id).toBe("claude-sonnet-4-5");
			expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		} finally {
			await session.dispose();
		}
	});

	test("keeps a level chosen after a fallback that had no earlier thinking entry", async () => {
		freshDir();
		const sessionManager = fallbackOnlyTranscript({ userPick: Effort.Low, secondHop: true });
		expect(sessionManager.buildSessionContext().configuredThinkingLevel).toBe(Effort.Low);

		const { session } = await createAgentSession(sessionOptions(sessionManager));
		try {
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		} finally {
			await session.dispose();
		}
	});

	test("still restores a thinking level recorded before the fallback", async () => {
		freshDir();
		const sessionManager = SessionManager.inMemory(tempDir);
		sessionManager.appendModelChange(PRIMARY);
		sessionManager.appendThinkingLevelChange(Effort.High, Effort.High);
		sessionManager.appendModelChange("openai-codex/gpt-5.6-sol", EPHEMERAL_MODEL_CHANGE_ROLE, FALLBACK);
		sessionManager.appendThinkingLevelChange(Effort.XHigh, Effort.XHigh);
		sessionManager.appendMessage({ role: "user", content: "continue", timestamp: Date.now() });
		expect(sessionManager.buildSessionContext().configuredThinkingLevel).toBe(Effort.High);

		const { session } = await createAgentSession(sessionOptions(sessionManager));
		try {
			expect(session.configuredThinkingLevel()).toBe(Effort.High);
		} finally {
			await session.dispose();
		}
	});

	test("switching sessions uses the configured default when only a fallback wrote a thinking level", async () => {
		freshDir();
		const target = await writeTranscript(fallbackOnlyTranscript({ secondHop: true }));
		const { session } = await createAgentSession(
			sessionOptions(SessionManager.create(tempDir, path.join(tempDir, "active"))),
		);
		try {
			session.setThinkingLevel(Effort.Medium);
			expect(session.configuredThinkingLevel()).toBe(Effort.Medium);
			await expect(session.switchSession(target)).resolves.toBe(true);
			expect(session.model?.id).toBe("claude-sonnet-4-5");
			expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		} finally {
			await session.dispose();
		}
	});
});

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import * as secrets from "@oh-my-pi/pi-coding-agent/secrets";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { getSessionsDir, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { getActiveProfile, getConfigRootDir, setProfile } from "@oh-my-pi/pi-utils/dirs";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

async function withClearedSecretEnv<T>(run: () => Promise<T>): Promise<T> {
	const removed: Array<[string, string]> = [];
	for (const [name, value] of Object.entries(process.env)) {
		if (
			!value ||
			value.length < 8 ||
			!(secrets.SECRET_ENV_PATTERNS.test(name) || secrets.CONNECTION_URL_PASSWORD_RE.test(value))
		) {
			continue;
		}
		removed.push([name, value]);
		delete process.env[name];
	}
	try {
		return await run();
	} finally {
		for (const [name, value] of removed) process.env[name] = value;
	}
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function withTempConfigRoot<T>(run: () => Promise<T>): Promise<T> {
	const originalProfile = getActiveProfile();
	const originalConfigDir = process.env.PI_CONFIG_DIR;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const configDirName = `.omp-sdk-session-${Snowflake.next()}`;
	try {
		process.env.PI_CONFIG_DIR = configDirName;
		setProfile(undefined);
		return await run();
	} finally {
		setProfile(undefined);
		restoreEnv("PI_CONFIG_DIR", originalConfigDir);
		restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
		setProfile(originalProfile);
		// Release the `<configRoot>/agent/models.db` cache so Windows can delete the root.
		closeModelCache();
		removeSyncWithRetries(path.join(os.homedir(), configDirName));
	}
}

function assistantText(session: AgentSession): string {
	return (session.messages.at(-1) as AssistantMessage).content
		.flatMap(block => (block.type === "text" ? [block.text] : []))
		.join(" ");
}

describe("createAgentSession session storage isolation", () => {
	const tempDirs: string[] = [];
	// One shared registry with an ambient-credential-free auth store skips the per-call
	// SQLite open and network model probe inside createAgentSession.
	let sharedAuthStorage: AuthStorage;
	let sharedModelRegistry: ModelRegistry;

	beforeAll(async () => {
		sharedAuthStorage = await AuthStorage.create(":memory:");
		sharedModelRegistry = new ModelRegistry(sharedAuthStorage);
	});

	afterAll(() => {
		sharedAuthStorage.close();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		LocalProtocolHandler.resetOverrideForTests();
		for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
	});

	/** Creates `<tmp>/project` (with `.omp/secrets.yml` when given) and returns session options rooted there. */
	function setup(secretsYml?: string) {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-session-isolation-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		const agentDir = path.join(tempDir, "agent");
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
		if (secretsYml) fs.writeFileSync(path.join(cwd, ".omp", "secrets.yml"), secretsYml);
		const options = (extra: Partial<CreateAgentSessionOptions> = {}): CreateAgentSessionOptions => ({
			...bareSessionOptions(),
			cwd,
			agentDir,
			modelRegistry: sharedModelRegistry,
			settings: Settings.isolated(secretsYml !== undefined ? { "secrets.enabled": "on" } : {}),
			...extra,
		});
		return { tempDir, cwd, agentDir, options };
	}

	const subagent = (registry: CreateAgentSessionOptions["agentRegistry"], agentId: string, displayName: string) => ({
		agentRegistry: registry,
		agentId,
		agentDisplayName: displayName,
		parentTaskPrefix: agentId,
		parentAgentId: "Main",
		taskDepth: 1,
	});

	it("uses the provided agentDir for the default persistent session root", async () => {
		const { agentDir, options } = setup();
		const { session } = await createAgentSession(options());
		try {
			expect(session.sessionFile?.startsWith(path.join(agentDir, "sessions"))).toBe(true);
			expect(session.sessionFile?.startsWith(getSessionsDir())).toBe(false);
		} finally {
			await session.dispose();
		}
	});

	it("keeps subagent local:// mappings from replacing the process-global override", async () => {
		const { tempDir, options } = setup();
		const globalOptions = {
			getArtifactsDir: () => path.join(tempDir, "active-artifacts"),
			getSessionId: () => "active-session",
		};
		LocalProtocolHandler.setOverride(globalOptions);
		const { session } = await createAgentSession(
			options({
				toolNames: [],
				...subagent(new AgentRegistry(), "Tan-local-override-test", "tan"),
				localProtocolOptions: {
					getArtifactsDir: () => path.join(tempDir, "parent-artifacts"),
					getSessionId: () => "parent-session",
				},
			}),
		);
		try {
			expect(LocalProtocolHandler.resolveOptions()).toBe(globalOptions);
		} finally {
			await session.dispose();
		}
	});

	it("does not replace a newer registry generation when creation expected the id to be absent", async () => {
		const { options } = setup();
		const registry = new AgentRegistry();
		const replacement = registry.register({
			id: "shared-worker",
			displayName: "replacement B",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "idle",
		});
		await expect(
			createAgentSession(options({ ...subagent(registry, "shared-worker", "late A"), expectedAgentRef: null })),
		).rejects.toThrow("already owned by another session generation");
		expect(registry.get("shared-worker")).toBe(replacement);
		expect(replacement).toMatchObject({ status: "idle", session: null });
	});

	it.each([
		{
			failure: "cannot restore its saved model",
			error: "Could not restore model missing-provider/missing-model",
			extra: (cwd: string): Partial<CreateAgentSessionOptions> => {
				const sessionManager = SessionManager.inMemory(cwd);
				sessionManager.appendModelChange("missing-provider/missing-model");
				return { sessionManager, hasUI: false };
			},
		},
		{
			failure: "is refused its agent id",
			error: "already owned by another session generation",
			// Only subagents pass `expectedAgentRef` in shipped code. Here the registration refuses the id that an
			// inline extension takes during startup, so every startup step before the registration has run.
			extra: (): Partial<CreateAgentSessionOptions> => {
				const registry = new AgentRegistry();
				const takeMain = () => {
					registry.register({ id: "Main", displayName: "main", kind: "main", session: null, status: "idle" });
				};
				return { agentRegistry: registry, expectedAgentRef: null, extensions: [takeMain] };
			},
		},
	])("keeps the live skill:// and rule:// lists when a top-level startup $failure", async ({ error, extra }) => {
		const { cwd, options } = setup();
		setActiveSkills([
			{ name: "live", description: "", filePath: "/skills/live/SKILL.md", baseDir: "/skills/live", source: "test" },
		]);
		setActiveRules([
			{
				name: "live",
				path: "/rules/live.md",
				content: "# live",
				_source: { provider: "test", providerName: "test", path: "/rules/live.md", level: "project" },
			},
		]);
		try {
			await expect(createAgentSession(options(extra(cwd)))).rejects.toThrow(error);
			expect((await new SkillProtocolHandler().complete()).map(entry => entry.value)).toEqual(["live"]);
			expect((await new RuleProtocolHandler().complete()).map(entry => entry.value)).toEqual(["live"]);
		} finally {
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
		}
	});

	it("reclaims an unrevivable parked generation before a fresh same-id spawn", async () => {
		const { tempDir, options } = setup();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		const lifecycle = AgentLifecycleManager.global();
		const registry = AgentRegistry.global();
		const corpse = registry.register({
			id: "reused-worker",
			displayName: "dead generation",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile: path.join(tempDir, "old-worker.jsonl"),
			status: "parked",
		});
		let session: AgentSession | undefined;
		try {
			({ session } = await createAgentSession(
				options({ ...subagent(registry, "reused-worker", "fresh generation"), expectedAgentRef: null }),
			));
			const replacement = registry.get("reused-worker");
			expect(replacement).not.toBe(corpse);
			expect(replacement?.session).toBe(session);
		} finally {
			await session?.dispose();
			await lifecycle.dispose();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("reuses the exact parked ref authorized for revival", async () => {
		const { tempDir, cwd, options } = setup();
		const sessionManager = SessionManager.create(cwd, tempDir);
		await sessionManager.ensureOnDisk();
		const sessionFile = sessionManager.getSessionFile();
		const registry = new AgentRegistry();
		const parked = registry.register({
			id: "revived-worker",
			displayName: "revived worker",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "parked",
		});
		const { session } = await createAgentSession(
			options({
				agentDir: undefined,
				sessionManager,
				...subagent(registry, "revived-worker", "revived worker"),
				expectedAgentRef: parked,
			}),
		);
		try {
			expect(registry.get("revived-worker")).toBe(parked);
			expect(parked).toMatchObject({ status: "running", session, sessionFile });
		} finally {
			await session.dispose();
		}
		expect(registry.get("revived-worker")).toBeUndefined();
	});

	it("suspends the exact Vibe owner scope before global lifecycle teardown", async () => {
		VibeSessionRegistry.resetGlobalForTests();
		const { options } = setup();
		const { session } = await createAgentSession(options());
		const suspend = vi.spyOn(VibeSessionRegistry.global(), "suspendScope");
		const lifecycleDispose = vi.spyOn(AgentLifecycleManager.global(), "dispose");
		const parentSessionId = session.sessionManager.getSessionId();
		const parentSessionFile = session.sessionManager.getSessionFile();

		await session.dispose();

		expect(suspend).toHaveBeenCalledWith(
			{ ownerId: "Main", parentSessionId, parentSessionFile },
			session.asyncJobManager,
		);
		expect(suspend.mock.invocationCallOrder[0]).toBeLessThan(lifecycleDispose.mock.invocationCallOrder[0]);
	});

	it("wires the discovered TTSR manager into the created session", async () => {
		const { options } = setup();
		const rulePath = "/tmp/sdk-ttsr-rule.md";
		const rule = {
			name: "sdk-ttsr-rule",
			path: rulePath,
			content: "Avoid forbidden output",
			condition: ["forbidden"],
			scope: ["text"],
			_source: { provider: "test", providerName: "test", path: rulePath, level: "project" as const },
		};
		const { session } = await createAgentSession(options({ rules: [rule] }));
		try {
			expect(session.ttsrManager?.checkDelta("forbidden", { source: "text" }).map(match => match.name)).toEqual([
				rule.name,
			]);
		} finally {
			await session.dispose();
		}
	});

	it("loads configured secrets per session alongside built-in credential redaction", async () => {
		await withClearedSecretEnv(async () => {
			const configuredSecret = "sdk-secret-token-123456";
			const { cwd, options } = setup("");
			const without = (await createAgentSession(options())).session;
			try {
				expect(without.obfuscator?.hasSecrets()).toBe(true);
				expect(without.obfuscator?.obfuscate(configuredSecret)).toBe(configuredSecret);
			} finally {
				await without.dispose();
			}
			fs.writeFileSync(path.join(cwd, ".omp", "secrets.yml"), `- type: plain\n  content: ${configuredSecret}\n`);
			const withSecrets = (await createAgentSession(options())).session;
			try {
				expect(withSecrets.obfuscator?.obfuscate(configuredSecret)).not.toContain(configuredSecret);
			} finally {
				await withSecrets.dispose();
			}
		});
	});

	it("keeps assistant secrets masked across reloads", async () => {
		await withClearedSecretEnv(() =>
			withTempConfigRoot(async () => {
				const secret = "sdk-secret-token-123456";
				const { cwd, agentDir, options } = setup(`- type: plain\n  content: ${secret}\n`);
				const model = getBundledModel("anthropic", "claude-sonnet-4-5");
				const obfuscator = new secrets.SecretObfuscator(
					[{ type: "plain", content: secret }],
					await secrets.getSecretPlaceholderKey(agentDir),
				);
				const masked = obfuscator.obfuscate(`token ${secret}`);
				const initialManager = SessionManager.create(cwd, path.join(agentDir, "sessions"));
				initialManager.appendMessage({
					...createAssistantMessage(masked),
					api: model.api,
					provider: model.provider,
					model: model.id,
				});
				await initialManager.flush();
				const sessionFile = initialManager.getSessionFile()!;
				await initialManager.close();

				const sessionManager = await SessionManager.open(sessionFile, path.dirname(sessionFile));
				const { session } = await createAgentSession(options({ sessionManager, model }));
				try {
					expect(assistantText(session)).toBe(masked);
					await session.reload();
					expect(assistantText(session)).toBe(masked);
				} finally {
					await session.dispose();
				}
			}),
		);
	});

	// Only configured entries requiring stable keyed tokens should create the key at startup.
	it.each([
		{ name: "no secrets file", yml: "", createsKey: false },
		{
			name: "replace-mode secret",
			yml: "- type: plain\n  mode: replace\n  content: replace-only-secret-123456\n",
			createsKey: false,
		},
		{ name: "ignored short (<8 char) secret", yml: "- type: plain\n  content: abc\n", createsKey: false },
		{ name: "obfuscate-mode secret", yml: "- type: plain\n  content: obfuscate-secret-123456\n", createsKey: true },
	])("placeholder key with $name", async ({ yml, createsKey }) => {
		await withClearedSecretEnv(async () => {
			const { agentDir, options } = setup(yml);
			const { session } = await createAgentSession(options());
			try {
				expect(await Bun.file(path.join(agentDir, "secret-placeholder.key")).exists()).toBe(createsKey);
			} finally {
				await session.dispose();
			}
		});
	});

	it("stores placeholder keys under the configured agentDir", async () => {
		await withClearedSecretEnv(() =>
			withTempConfigRoot(async () => {
				const { agentDir, options } = setup("- type: plain\n  content: agent-dir-secret-123456\n");
				const { session } = await createAgentSession(options());
				try {
					expect(fs.existsSync(path.join(agentDir, "secret-placeholder.key"))).toBe(true);
					expect(fs.existsSync(path.join(getConfigRootDir(), "secret-placeholder.key"))).toBe(false);
				} finally {
					await session.dispose();
				}
			}),
		);
	});
});

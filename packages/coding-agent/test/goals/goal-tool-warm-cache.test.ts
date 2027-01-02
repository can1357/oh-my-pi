import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { carriesToolChanges } from "@oh-my-pi/pi-ai/utils/tool-carry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { createModeTerminal } from "../helpers/mode-terminal";

// An OpenAI-compatible API cannot carry a mid-conversation tool change, so a roster change made
// while its prompt cache is warm is held until the next context refresh (issue #23504).
const PROVIDER = "baseten";
const MODEL_ID = "zai-org/GLM-5.2";

describe("goal tool activation while the prompt cache is warm", () => {
	let tempDir: TempDir;
	let originalProject: string;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let declared: string[][];

	beforeEach(async () => {
		initTheme();
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-goal-warm-cache-");
		// The in-memory session takes the project dir as its cwd, and the status line reads that dir's repository:
		// move it first, or the mode reads the checkout running the tests.
		originalProject = getProjectDir();
		setProjectDir(tempDir.path());
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime(PROVIDER, "test-key");
		const model = getBundledModel(PROVIDER, MODEL_ID);
		expect(carriesToolChanges(model)).toBe(false);
		declared = [];
		// Every reply reports a freshly written 5-minute cache entry, so the transcript's cache stays warm.
		const mock = createMockModel({
			provider: PROVIDER,
			id: MODEL_ID,
			handler: (context: Context) => {
				declared.push((context.tools ?? []).map(tool => tool.name));
				return {
					content: ["Which option: a, b, or c?"],
					usage: { input: 100, cacheRead: 5000, cacheWrite: 5000, cttl: { ephemeral5m: 5000, ephemeral1h: 0 } },
				};
			},
		});
		({ session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			model,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
		}));
		session.agent.streamFn = (target, context, options) =>
			mock.stream({ ...target, api: mock.model.api }, context, options);
		vi.spyOn(vcs, "repo").mockReturnValue(null);
		vi.spyOn(vcs, "git").mockReturnValue(null);
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		await mode.init({ suppressWelcomeIntro: true });
		// A sent turn whose reply warmed the cache: a plain roster change is now held.
		await session.prompt("hello");
		expect(declared.at(-1)).not.toContain("goal");
	});

	afterEach(async () => {
		// Restore in `finally`: a failed teardown must not leave later test files in this process in the temp dir.
		try {
			vi.restoreAllMocks();
			mode.stop();
			await session.dispose();
			authStorage.close();
			resetSettingsForTest();
		} finally {
			// setProjectDir chdir'd into the temp dir; Windows cannot delete the process cwd.
			setProjectDir(originalProject);
			tempDir.removeSync();
		}
	});

	it.each([
		["/guided-goal", () => mode.handleGuidedGoalCommand("ship it")],
		["/goal", () => mode.handleGoalModeCommand("Ship the release")],
	])("%s declares the goal tool on every following request", async (_command, run) => {
		const before = declared.length;
		await run();
		await session.waitForIdle();
		await session.prompt("a");

		const after = declared.slice(before);
		expect(after.length).toBeGreaterThan(0);
		for (const tools of after) expect(tools).toContain("goal");
	});
});

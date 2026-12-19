/**
 * A session's Mnemopi backend starts in the background so session creation stays fast, but its
 * first prompt must not overtake that start: with `mnemopi.autoRecall` on, the first request carries
 * the recalled memories, and a `recall` during that turn finds an initialised backend. `omp -p` and
 * RPC clients prompt the moment the session exists (#22729).
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const model = getBundledModel("muse-code", "muse-spark-1.3-contributor");
const MEMORY = "Production deployments of the web service require approval from the release captain.";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

describe("Mnemopi startup and a session's first prompt", () => {
	it("recalls stored memories into the first request of a session prompted right after creation", async () => {
		using dir = TempDir.createSync("mnemopi-first-prompt-");
		const auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("muse-code", "test-key");
		const systemPrompts: string[] = [];
		const mock = createMockModel({ handler: { content: [{ type: "text", text: "ok" }] } });
		const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
		vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
			realStreamFactory(
				settings,
				(streamModel, context, options) => {
					systemPrompts.push((context.systemPrompt ?? []).join("\n"));
					return mock.stream(streamModel, context, options);
				},
				slow,
			),
		);
		const started = Promise.withResolvers<void>();
		const realStart = mnemopiBackend.start;
		vi.spyOn(mnemopiBackend, "start").mockImplementation(async options => {
			await realStart.call(mnemopiBackend, options);
			started.resolve();
		});
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
			"compaction.enabled": false,
			"task.enableLsp": false,
			"autolearn.enabled": false,
			"memory.backend": "mnemopi",
			"mnemopi.scoping": "global",
			"mnemopi.dbPath": dir.join("mnemopi.db"),
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.recallRelevance": "off",
			"mnemopi.autoRecall": true,
			"mnemopi.autoRetain": false,
		});
		const open = async (name: string) =>
			(
				await sdk.createAgentSession({
					cwd: dir.path(),
					agentDir: dir.path(),
					authStorage: auth,
					modelRegistry: new ModelRegistry(auth, dir.join("models.yml"), { settings, cacheDbPath: ":memory:" }),
					model,
					settings,
					sessionManager: SessionManager.create(dir.path(), dir.join(name)),
					toolNames: [],
					...LEAN_STARTUP,
					rules: [],
				})
			).session;
		try {
			// An earlier process stored the memory.
			const seeding = await open("seed");
			await started.promise;
			await getMnemopiSessionState(seeding)!.rememberScoped(MEMORY);
			await seeding.dispose();

			// A fresh process prompts as soon as its session exists, as `omp -p` and RPC do.
			const session = await open("fresh");
			try {
				await session.prompt("What approval is required to deploy the production web service?");
			} finally {
				await session.dispose();
			}
			expect(systemPrompts).toHaveLength(1);
			expect(systemPrompts[0]).toContain("release captain");
		} finally {
			auth.close();
		}
	}, 60_000);
});

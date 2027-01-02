import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LocalProtocolHandler, parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { TanCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/tan-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { useTempAgentDir } from "../../helpers/session-dirs-3";

interface CapturedRunContext {
	signal: AbortSignal;
}

type CapturedRun = (ctx: CapturedRunContext) => Promise<unknown>;

/** Sessions a test opened; each releases its ownership claim before the temp agent dir is removed. */
const openManagers: SessionManager[] = [];

// Registered before `useTempAgentDir` so each session closes, and releases its claim on
// the transcript inside that dir, before the helper deletes the dir.
afterEach(async () => {
	vi.restoreAllMocks();
	for (const manager of openManagers.splice(0)) await manager.close();
});

const dirs = useTempAgentDir("omp-tan-artifacts-");

/**
 * Dispatch one `/tan` against a real persisted parent session, then hand back
 * the clone's session manager. The SDK call records its options and fails, so
 * the test reads the manager the controller actually built without running a
 * whole agent turn.
 */
async function dispatchTan() {
	const parent = SessionManager.create(dirs.cwd, dirs.cwd);
	openManagers.push(parent);
	let run: CapturedRun | undefined;
	const register = vi.fn((_type: string, _label: string, next: CapturedRun) => {
		run = next;
		return "job-123";
	});
	const session = {
		agent: { promptCacheKey: undefined, normalizedTools: () => [] },
		model: { provider: "anthropic", id: "claude-sonnet-4-5" },
		asyncJobManager: { register },
		sessionId: "parent-session",
		transcriptEpoch: 0,
		isSessionTransitioning: false,
		getPlanModeState: () => undefined,
		configuredThinkingLevel: () => undefined,
		systemPrompt: ["system prompt"],
		getActiveToolNames: () => ["read", "bash"],
		getEnabledToolNames: () => ["read", "bash"],
		getMountedToolCommandNames: () => [],
		modelRegistry: { authStorage: {} },
		getAgentId: () => undefined,
		messages: [] as AgentMessage[],
		generateTitle: async () => null,
		sendCustomMessage: async () => {},
	};
	const ctx = {
		session,
		sessionManager: parent,
		eventBus: new EventBus(),
		settings: Settings.isolated({ "task.enableLsp": true }),
		showStatus: vi.fn(),
		showError: vi.fn(),
		dispatchTangent: vi.fn(() => ({ start: vi.fn(), [Symbol.dispose]: vi.fn() })),
	} as unknown as InteractiveModeContext;
	// Track the fork's manager as soon as it exists: it owns a transcript and a claim
	// even when the run below never builds the clone session.
	const realForkFrom = SessionManager.forkFrom;
	vi.spyOn(SessionManager, "forkFrom").mockImplementation(async (...args) => {
		const cloneManager = await realForkFrom(...args);
		openManagers.push(cloneManager);
		return cloneManager;
	});
	let captured: CreateAgentSessionOptions | undefined;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		captured = options;
		throw new Error("tan clone session not built for this test");
	});

	expect(await new TanCommandController(ctx).start("write the release note")).toBe(true);
	if (!run) throw new Error("no tan job was registered");
	return { parent, run, captured: () => captured };
}

describe("tan clone artifacts", () => {
	// Regression: the clone minted spill ids from its own manager rooted at
	// `<parent>/<cloneId>/local`, while `local://<N>` resolved against the parent's
	// root, so a clone's own spill read back as the parent's unrelated file — or not at all.
	it("allocates the clone's spills from the parent's manager so local:// reads them back", async () => {
		const tan = await dispatchTan();
		await expect(tan.run({ signal: new AbortController().signal })).rejects.toThrow(
			"tan clone session not built for this test",
		);
		const options = tan.captured();
		const cloneManager = options?.sessionManager;
		const localProtocolOptions = options?.localProtocolOptions;
		if (!cloneManager || !localProtocolOptions) {
			throw new Error("the clone session was not created");
		}

		// The parent already owns spill 0; the clone's spill must continue that id space.
		expect(await tan.parent.saveArtifact("parent output")).toBe("0");
		const id = await cloneManager.saveArtifact("clone output");
		expect(id).toBe("1");
		const spill = await new LocalProtocolHandler().resolve(parseInternalUrl(`local://${id}.log`), {
			localProtocolOptions,
		});
		expect(spill.content).toBe("clone output");
	});
});

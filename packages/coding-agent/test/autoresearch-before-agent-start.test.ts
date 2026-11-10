import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import { closeAllAutoresearchStorages } from "@oh-my-pi/pi-coding-agent/autoresearch/storage";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	SessionStartEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";

/** Registers the autoresearch extension against a stub API and starts its session in `cwd`. */
async function startedHandler(cwd: string) {
	const handlers: Record<string, ExtensionHandler<unknown, unknown>> = {};
	const activeTools: string[] = [];
	const noop = () => {};
	createAutoresearchExtension({
		appendEntry: noop,
		exec: async () => ({ code: 0, stderr: "", stdout: "" }),
		on: (event: string, handler: ExtensionHandler<unknown, unknown>) => {
			handlers[event] = handler;
		},
		registerCommand: noop,
		registerShortcut: noop,
		registerTool: noop,
		getActiveTools: () => [...activeTools],
		setActiveTools: async (names: string[]) => {
			activeTools.splice(0, activeTools.length, ...names);
		},
		sendUserMessage: noop,
		sendMessage: noop,
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd,
		hasUI: false,
		hasPendingMessages: () => false,
		sessionManager: {
			getSessionId: () => "session-bas-test",
			iterateBranch: () =>
				[
					{
						type: "custom",
						customType: "autoresearch-control",
						id: "ctrl-1",
						parentId: null,
						timestamp: new Date(0).toISOString(),
						data: { mode: "on", goal: "speed up the thing" },
					},
				].values(),
		},
	} as unknown as ExtensionContext;
	const sessionStart = handlers.session_start as ExtensionHandler<SessionStartEvent> | undefined;
	const beforeAgentStart = handlers.before_agent_start as
		| ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>
		| undefined;
	if (!sessionStart || !beforeAgentStart)
		throw new Error("autoresearch must register session_start and before_agent_start");
	await sessionStart({ type: "session_start" } as SessionStartEvent, ctx);
	return async (systemPrompt: string[] | undefined) => {
		const event = { type: "before_agent_start", reason: "prompt", prompt: "kick off", systemPrompt };
		const result = (await beforeAgentStart(event as BeforeAgentStartEvent, ctx)) as BeforeAgentStartEventResult;
		return result.systemPrompt as string[];
	};
}

describe("autoresearch before_agent_start handler", () => {
	let dbDir: TempDir;
	let cwdDir: TempDir;

	beforeEach(() => {
		dbDir = TempDir.createSync("pi-autoresearch-bas-test-");
		process.env.OMP_AUTORESEARCH_DB_DIR = dbDir.path();
		cwdDir = TempDir.createSync("pi-autoresearch-bas-cwd-");
		const gitDir = `${cwdDir.path()}/.git`;
		vi.spyOn(vcs, "git").mockReturnValue({ currentBranch: async () => "autoresearch/test" } as unknown as VcsGitRepo);
		vi.spyOn(vcs, "gitInfo").mockReturnValue({
			commonDir: gitDir,
			gitDir,
			gitEntryPath: gitDir,
			headPath: `${gitDir}/HEAD`,
			isReftable: false,
			repoRoot: cwdDir.path(),
		});
	});

	afterEach(() => {
		delete process.env.OMP_AUTORESEARCH_DB_DIR;
		closeAllAutoresearchStorages();
		cwdDir.removeSync();
		dbDir.removeSync();
		vi.restoreAllMocks();
	});

	// #3665: an unset upstream system prompt crashed with `event.systemPrompt.join is not a function`.
	it("renders the autoresearch block without an upstream system prompt (issue #3665)", async () => {
		const blocks = await (await startedHandler(cwdDir.path()))(undefined);
		expect(blocks).toHaveLength(1);
		expect(blocks[0]).toContain("Autoresearch Mode");
	});

	it("joins upstream system prompt blocks into the rendered base prompt", async () => {
		const [rendered] = await (await startedHandler(cwdDir.path()))(["alpha block", "beta block"]);
		expect(rendered?.startsWith("alpha block\n\nbeta block")).toBe(true);
	});
});

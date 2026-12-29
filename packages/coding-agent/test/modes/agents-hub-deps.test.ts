import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { createAgentsHubDeps } from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

const SOURCE = "agents-hub-deps-test";

describe("generating an agent in /agents", () => {
	let kit: LeanSessionKit;
	let restoreDirs: () => void;

	beforeEach(() => {
		restoreDirs = __saveDirsForTests();
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registerMockApi(SOURCE);
		kit = new LeanSessionKit("pi-agents-hub-deps-", { keys: ["anthropic"] });
		setAgentDir(kit.dir.path());
	});

	afterEach(async () => {
		try {
			closeModelCache();
			await kit[Symbol.asyncDispose]();
		} finally {
			vi.restoreAllMocks();
			unregisterCustomApis(SOURCE);
			restoreDirs();
			IrcBus.resetGlobalForTests();
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
		}
	});

	/** Runs the hub's generator on a model that answers once `onRequest` settles. */
	function generate(onRequest?: () => Promise<unknown>): Promise<string> {
		const model = createMockModel({
			provider: "anthropic",
			id: "agents-hub-deps",
			responses: [
				async () => {
					await onRequest?.();
					return { content: ['{"identifier":"helper"}'] };
				},
			],
		});
		vi.spyOn(kit.modelRegistry, "refresh").mockResolvedValue(undefined);
		vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([model]);
		const settings = Settings.isolated({ "retry.enabled": false });
		const deps = createAgentsHubDeps(kit.dir.path(), settings, kit.modelRegistry, () => ({
			explicit: [],
			mode: "explicit-only",
			configured: [],
			configuredLevel: "user",
		}));
		return deps.generateAgent("Reviews code", () => {});
	}

	it("keeps subagent messages going to the main agent", async () => {
		const host = await kit.start();
		const received: string[] = [];
		vi.spyOn(host, "deliverIrcMessage").mockImplementation(async (message: IrcMessage) => {
			received.push(message.body);
			return "injected";
		});
		const report = (body: string) => IrcBus.global().send({ from: "Worker", to: MAIN_AGENT_ID, body });

		await generate(() => report("during"));

		expect(await report("after")).toMatchObject({ outcome: "injected" });
		expect(received).toEqual(["during", "after"]);
	});

	it("keeps the main agent's parked subagents revivable", async () => {
		await kit.start();
		const received: string[] = [];
		const revived = {
			isStreaming: false,
			deliverIrcMessage: async (message: IrcMessage) => {
				received.push(message.body);
				return "woken";
			},
			dispose: async () => {},
		} as unknown as AgentSession;
		AgentRegistry.global().register({
			id: "Worker",
			displayName: "task",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt("Worker", { idleTtlMs: 0, revive: async () => revived });

		await generate();

		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "Worker", body: "continue" });
		expect(receipt.outcome).toBe("revived");
		expect(received).toEqual(["continue"]);
	});
});

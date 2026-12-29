import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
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
const SPEC = '{"identifier":"helper"}';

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

	/** Runs the hub's generator on a model that gives `response`, after `onRequest` settles. */
	function generate(response: MockResponse, onRequest?: () => Promise<unknown>): Promise<string> {
		const model = createMockModel({
			provider: "anthropic",
			id: "agents-hub-deps",
			responses: [
				async () => {
					await onRequest?.();
					return response;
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

	it.each([
		{ outcome: "succeeds", response: { content: [SPEC] }, generated: SPEC },
		{ outcome: "fails", response: { throw: "model unavailable" }, generated: undefined },
		{ outcome: "is aborted", response: { stopReason: "aborted" as const }, generated: undefined },
	])("keeps subagent messages going to the main agent when it $outcome", async ({ response, generated }) => {
		const host = await kit.start();
		const received: string[] = [];
		vi.spyOn(host, "deliverIrcMessage").mockImplementation(async (message: IrcMessage) => {
			received.push(message.body);
			return "injected";
		});
		const report = (body: string) => IrcBus.global().send({ from: "Worker", to: MAIN_AGENT_ID, body });

		const generation = generate(response, () => report("during"));
		if (generated === undefined) await expect(generation).rejects.toThrow();
		else expect(await generation).toBe(generated);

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
			session: null,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt("Worker", { idleTtlMs: 0, revive: async () => revived });

		await generate({ content: [SPEC] });

		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: "Worker", body: "continue" });
		expect(receipt.outcome).toBe("revived");
		expect(received).toEqual(["continue"]);
	});
});

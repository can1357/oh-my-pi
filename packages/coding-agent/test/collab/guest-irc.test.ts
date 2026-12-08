import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { useSessionHarness } from "../helpers/agent-session-8";
import { guestContext, hostContext, runDeferred, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

describe("IRC to a collab guest", () => {
	const harness = useSessionHarness();
	beforeEach(() => {
		installInMemoryRelay();
	});
	afterEach(async () => {
		await runDeferred();
		uninstallInMemoryRelay();
	});

	it.each(["control", "view"])("rejects messages on a %s link and accepts them after leaving", async access => {
		const registry = new AgentRegistry();
		const { session, sessionManager, mock } = harness.create({
			mock: { handler: () => ({ content: ["local reply"] }) },
			settings: { "todo.enabled": false },
			agent: { convertToLlm },
			config: { agentId: MAIN_AGENT_ID, agentRegistry: registry },
		});
		registry.register({ id: MAIN_AGENT_ID, displayName: "Main", kind: "main", session });
		const host = await startHost(hostContext());
		const guest = new CollabGuestLink(guestContext({ sessionManager, session }));
		const bus = new IrcBus(registry);
		// Mesh delivery uses localOnly after resolving the target PID on the sender.
		const send = (body: string) => bus.send({ localOnly: true, from: "43210", to: MAIN_AGENT_ID, body });

		try {
			await guest.join(access === "control" ? host.link : host.viewLink);
			const receipt = await send("do not run this on the replica");
			await session.waitForIdle();
			expect({ receipt, localModelCalls: mock.calls.length }).toMatchObject({
				receipt: { outcome: "failed", error: expect.stringContaining("collab guest replica") },
				localModelCalls: 0,
			});
			expect(bus.take(MAIN_AGENT_ID)).toBeUndefined();
			expect(
				session.messages.some(message => message.role === "custom" && message.customType === "irc:incoming"),
			).toBe(false);
		} finally {
			await guest.leave("test cleanup");
		}

		expect((await send("this is for the local session")).outcome).toBe("woken");
		await session.waitForIdle();
		expect(JSON.stringify(mock.calls[0]?.context.messages)).toContain("this is for the local session");
	});
});

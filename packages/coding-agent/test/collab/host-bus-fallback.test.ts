import { afterEach, beforeEach, expect, it } from "bun:test";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

// Embedders on the previous InteractiveMode constructor signature wire only a
// session `eventBus`; the host must fall back to it so depth-1 subagent
// frames keep reaching collaboration guests.

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
});

afterEach(async () => {
	await cleanupCollab();
	AgentRegistry.resetGlobalForTests();
});

it("broadcasts subagent frames from a session-bus-only embedding", async () => {
	const { ctx } = hostFixture();
	const hostBus = new EventBus();
	ctx.eventBus = hostBus;
	const guest = (await startHost(ctx)).join("probe-guest", true);
	await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "never welcomed");

	// Depth-1 frame on the session bus — the only bus this embedding has.
	const data = { id: "FallbackScout", agent: "task", status: "started", parentToolCallId: "call-fallback", index: 1 };
	hostBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data);
	const mirrored = () =>
		guest.frames.filter(frame => frame.t === "bus" && frame.channel === TASK_SUBAGENT_LIFECYCLE_CHANNEL);
	await waitFor(() => mirrored().length > 0, "the subagent frame never reached the guest");
	// Give any duplicate emit a tick to land before counting.
	await Bun.sleep(25);
	expect(mirrored()).toEqual([{ t: "bus", channel: TASK_SUBAGENT_LIFECYCLE_CHANNEL, data }]);
}, 20000);

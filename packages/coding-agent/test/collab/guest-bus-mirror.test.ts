import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { cleanupCollab, guestContext, onCleanup, welcomingRoom } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";

// The guest mirrors host EventBus traffic onto the local session and
// observability buses. When an SDK embedder wires the SAME EventBus into both
// slots, the mirror must emit each frame exactly once.

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});

afterEach(async () => {
	await cleanupCollab();
	mock.restore();
	AgentRegistry.resetGlobalForTests();
});

it("emits an aliased bus frame exactly once", async () => {
	const room = await welcomingRoom("bus-mirror-room-1");
	const sharedBus = new EventBus();
	const mirrored: unknown[] = [];
	const firstFrame = Promise.withResolvers<void>();
	sharedBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, frame => {
		mirrored.push(frame);
		firstFrame.resolve();
	});
	const guest = new CollabGuestLink(guestContext({ eventBus: sharedBus, subagentEventBus: sharedBus }));
	onCleanup(() => guest.leave("test cleanup").catch(() => {}));
	await guest.join(room.link);

	const data = { id: "MirroredScout", agent: "task", agentSource: "bundled", status: "started", index: 1 };
	room.socket.send({ t: "bus", channel: TASK_SUBAGENT_LIFECYCLE_CHANNEL, data });
	await firstFrame.promise;
	// Give any duplicate emit a tick to land before counting.
	await Bun.sleep(25);
	expect(mirrored).toEqual([data]);
});

import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import type { AgentSnapshot } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	getRunningSubagentBadgeAgentIds,
	getRunningSubagentBadgeRegistry,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/running-subagent-badge";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cleanupCollab, guestContext, onCleanup, welcomingRoom } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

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

const agents = (...ids: string[]): AgentSnapshot[] =>
	ids.map((id, index) => ({
		id,
		displayName: `Remote ${index + 1}`,
		kind: "sub",
		parentId: "Main",
		status: "running",
		hasSessionFile: true,
		createdAt: 1000 + index,
		lastActivity: 2000 + index,
	}));

it("uses the guest mirror registry and refreshes on join, resnapshot, and leave", async () => {
	const room = await welcomingRoom("badge-room-1");
	room.agents = agents("remote-one");
	let badged = 0;
	const ctx: InteractiveModeContext = guestContext({
		statusLine: {
			setRunningSubagents: (agentIds: readonly string[]) => {
				badged = agentIds.length;
				return true;
			},
		},
		syncRunningSubagentBadge: () => {
			const registry = getRunningSubagentBadgeRegistry(ctx.collabGuest, AgentRegistry.global());
			ctx.statusLine.setRunningSubagents(getRunningSubagentBadgeAgentIds(registry));
		},
	});
	const guest = new CollabGuestLink(ctx);
	onCleanup(() => guest.leave("test cleanup").catch(() => {}));

	await guest.join(room.link);
	expect(ctx.collabGuest).toBe(guest);
	expect(badged).toBe(1);

	room.welcome(agents("remote-one", "remote-two"));
	await waitFor(() => badged === 2, "the resnapshot never refreshed the badge");

	await guest.leave("test cleanup");
	expect(ctx.collabGuest).toBeUndefined();
	expect(badged).toBe(0);
});

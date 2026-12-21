/**
 * Contract: a host whose subagents report progress faster than its uplink drains
 * stays shared. A progress frame is a subagent's whole progress so far, so only
 * the newest one per subagent waits in the send queue: dozens of subagents can't
 * fill it behind a slow guest's welcome and end the room.
 */
import { afterEach, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL, TASK_SUBAGENT_PROGRESS_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { cleanupCollab, collabEnded, drainUntil, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, makeSnapshot, waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

/** More progress frames than the send queue admits (256 entries). */
const FLOOD = 2_000;
const SUBAGENTS = 37;

interface Progress {
	progress: { id: string; toolCount: number };
}

async function busyHost() {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const fixture = hostFixture(makeSnapshot());
	const bus = new EventBus();
	fixture.ctx.eventBus = bus;
	const { frames } = (await startHost(fixture.ctx)).join("slow");
	const busFrames = (channel: string) =>
		frames.flatMap(frame => (frame.t === "bus" && frame.channel === channel ? [frame.data as Progress] : []));
	return { ...fixture, bus, frames, busFrames, hostWs: probe.hostSocket() };
}

const isFinal = (frame: CollabFrame) => frame.t === "snapshot-chunk" && frame.final;

it("keeps a slow guest joined through a flood of subagent progress, with each subagent's newest progress", async () => {
	const { seen, bus, append, frames, busFrames, hostWs } = await busyHost();
	// The welcome and the first chunk leave; the uplink is then full.
	await waitFor(() => frames.some(frame => frame.t === "snapshot-chunk"), "first chunk never arrived");
	expect(frames.some(isFinal)).toBe(false);

	// eval `agent()`-style spawns: all index 0 with no parent call, told apart by id.
	for (let i = 0; i < FLOOD; i++) {
		bus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, { index: 0, progress: { id: `agent-${i % SUBAGENTS}`, toolCount: i } });
		if (i % 500 === 0) {
			append({
				type: "custom_message",
				id: `during-${i}`,
				parentId: null,
				timestamp: "2026-11-01T00:00:00Z",
				customType: "note",
				content: "",
				display: true,
			} satisfies SessionEntry);
		}
	}
	expect(collabEnded(seen)).toEqual([]);

	// Every session entry arrives; of the progress, each subagent's newest, once.
	await drainUntil(
		hostWs,
		() => frames.some(frame => frame.t === "entry" && frame.entry.id === "during-1500"),
		"entries appended during the welcome never arrived",
	);
	expect(frames.some(isFinal)).toBe(true);
	const entries = frames.flatMap(frame => (frame.t === "entry" ? [frame.entry.id] : []));
	expect(entries).toEqual(["during-0", "during-500", "during-1000", "during-1500"]);
	const progress = () => busFrames(TASK_SUBAGENT_PROGRESS_CHANNEL);
	await drainUntil(hostWs, () => progress().length >= SUBAGENTS, "newest progress never arrived");
	const newest = new Map(progress().map(data => [data.progress.id, data.progress.toolCount]));
	expect(newest.size).toBe(SUBAGENTS);
	// The last frame each subagent sent: the largest i below FLOOD with i % SUBAGENTS === its number.
	for (const [id, toolCount] of newest) {
		const agent = Number(id.slice("agent-".length));
		expect(toolCount).toBe(agent + SUBAGENTS * Math.floor((FLOOD - 1 - agent) / SUBAGENTS));
	}
	expect(progress().length).toBeLessThan(256);
	expect(collabEnded(seen)).toEqual([]);
}, 20_000);

it("relays every lifecycle frame: only progress is coalesced", async () => {
	const { seen, bus, frames, busFrames, hostWs } = await busyHost();
	await drainUntil(hostWs, () => frames.some(isFinal), "welcome never finished");
	for (let i = 0; i < 3; i++) {
		bus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { index: 0, parentToolCallId: "call-1", status: `s${i}` });
	}
	await drainUntil(
		hostWs,
		() => busFrames(TASK_SUBAGENT_LIFECYCLE_CHANNEL).length === 3,
		"lifecycle frames were lost",
	);
	expect(collabEnded(seen)).toEqual([]);
}, 20_000);

/**
 * Contract: a session larger than the send budget is still shareable, and what
 * a welcome snapshot is charged for is what the queue will hold.
 *
 * The budget admits an entry with nothing ahead of it whatever it costs, which
 * is the only reason an oversized snapshot ships at all. That exception is
 * worthless if the host puts something ahead of it itself, so the welcome and
 * the chunks built with it are one queue entry; and the traffic the same hello
 * generates has to be droppable, or the join notice ends sharing over the
 * snapshot it just admitted. A join whose welcome the queue refused must
 * register nothing: no participant, no notice, no pending ask.
 */
import { afterEach, expect, it } from "bun:test";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { cleanupCollab, drainUntil, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { HIGH_WATER_MARK, instrumentRelay, waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

const message = (id: string, bytes: number): SessionEntry => ({
	type: "message",
	id,
	parentId: null,
	timestamp: "2026-09-09T00:00:00Z",
	message: { role: "user", content: "x".repeat(bytes), timestamp: 0 },
});

it("registers nothing for a join whose welcome the queue refused", async () => {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	// 34 x 512 KiB is ~17 MiB: past `MAX_PENDING_SEND_BYTES`, so nothing but the
	// empty-queue exception can admit it.
	const { ctx, seen, append } = hostFixture({
		header: { type: "session", id: "sess-large", timestamp: "2026-09-09T00:00:00Z", cwd: "/tmp" },
		entries: Array.from({ length: 34 }, (_, i) => message(`big-${i}`, 512 * 1024)),
	});
	const { host, join } = await startHost(ctx);
	const hostWs = probe.hostSocket();

	// A guest that does join, so there is a writable peer to hold an ask.
	const resident = join("resident", true);
	await drainUntil(
		hostWs,
		() => resident.frames.some(frame => frame.t === "snapshot-chunk" && frame.final),
		"the resident never received a complete snapshot",
		20_000,
	);
	const settledDrain = Date.now() + 200;
	await drainUntil(hostWs, () => Date.now() > settledDrain, "unreachable");

	const ask = host.requestGuestUi({ kind: "select", title: "pick one", options: [{ label: "yes" }] });
	if (!ask) throw new Error("the host had no writable peer to ask");
	let settled: unknown;
	void ask.then(result => {
		settled = result;
	});

	// One replica-bearing broadcast, admitted while the transport is already past
	// its high-water mark so it stays queued rather than being handed straight to
	// the socket. It cannot be shed and it cannot be dropped, so it keeps the
	// empty-queue floor out of reach and the next oversized welcome has nowhere to go.
	hostWs.bufferedAmount = HIGH_WATER_MARK;
	append(message("live", 200 * 1024));
	await Bun.sleep(50);

	const refused = join("refused", true);
	await Bun.sleep(200);

	// No welcome, so no join, and it was never handed the pending ask.
	expect(refused.frames.filter(frame => frame.t === "welcome" || frame.t === "ui-request")).toEqual([]);
	expect(seen.notices.filter(notice => notice.includes("refused joined"))).toEqual([]);
	expect(seen.participantCounts.filter(count => count > 2)).toEqual([]);

	// The one guest that could answer leaves, which returns the ask to the retained
	// state for whichever writer joins next rather than settling it.
	resident.socket.close();
	await waitFor(() => seen.notices.some(notice => notice.includes("resident left")), "resident never left", 8_000);
	await Bun.sleep(100);
	expect(settled).toBeUndefined();
	await host.stop("test done");
	await waitFor(() => settled !== undefined, "stopping the host never settled the retained ask");
	expect(settled).toEqual({ kind: "unavailable" });
}, 120_000);

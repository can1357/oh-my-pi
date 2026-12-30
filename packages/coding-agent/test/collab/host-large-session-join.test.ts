/**
 * Contract: a session larger than the send budget is still shareable, whatever
 * the queue holds when a guest says hello.
 *
 * Live traffic ahead of a welcome does not keep it out of the queue. Another
 * guest's welcome ahead of it does, because only one oversized snapshot may be
 * held at a time: the join then waits, registering nothing (no participant, no
 * notice, no pending ask), and is answered once that welcome leaves the queue.
 */
import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { cleanupCollab, drainUntil, hostFixture, startHost, type TestGuest } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { HIGH_WATER_MARK, instrumentRelay, waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	await cleanupCollab();
	vi.restoreAllMocks();
});

const message = (id: string, bytes: number): SessionEntry => ({
	type: "message",
	id,
	parentId: null,
	timestamp: "2026-09-09T00:00:00Z",
	message: { role: "user", content: "x".repeat(bytes), timestamp: 0 },
});

// 34 x 512 KiB is ~17 MiB: past `MAX_PENDING_SEND_BYTES` on its own.
const ENTRY_IDS = Array.from({ length: 34 }, (_, i) => `big-${i}`);

/** A throttled host sharing a session over the send budget. */
async function shareLargeSession() {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const fixture = hostFixture({
		header: { type: "session", id: "sess-large", timestamp: "2026-09-09T00:00:00Z", cwd: "/tmp" },
		entries: ENTRY_IDS.map(id => message(id, 512 * 1024)),
	});
	const started = await startHost(fixture.ctx);
	const sendBatch = spyOn(CollabSocket.prototype, "sendBatch");
	/** Resolves once the host has answered `count` hellos with a welcome, admitted or refused. */
	const helloCount = (count: number) =>
		waitFor(() => sendBatch.mock.calls.length >= count, `the host never handled hello ${count}`);
	return { ...fixture, ...started, hostWs: probe.hostSocket(), helloCount };
}

const welcomed = (guest: TestGuest) => guest.frames.some(frame => frame.t === "welcome");
const complete = (guest: TestGuest) => guest.frames.some(frame => frame.t === "snapshot-chunk" && frame.final);
const entryIds = (guest: TestGuest) =>
	guest.frames.flatMap(frame => (frame.t === "snapshot-chunk" ? frame.entries.map(entry => entry.id) : []));

it("welcomes a guest behind live traffic that is still queued", async () => {
	const { join, append, hostWs, helloCount } = await shareLargeSession();
	const resident = join("resident", true);
	await drainUntil(hostWs, () => complete(resident), "the resident never received a complete snapshot", 20_000);

	// Admitted past the high-water mark, so it stays queued ahead of the join.
	hostWs.bufferedAmount = HIGH_WATER_MARK;
	append(message("live", 200 * 1024));
	const joiner = join("joiner", true);
	await helloCount(2);
	expect(welcomed(joiner)).toBe(false);

	await drainUntil(hostWs, () => complete(joiner), "the joiner never received a complete snapshot", 20_000);
	expect(entryIds(joiner)).toEqual(ENTRY_IDS);
}, 60_000);

it("holds a join behind another guest's welcome, registering nothing until its turn", async () => {
	const { host, join, seen, hostWs, helloCount } = await shareLargeSession();
	const ahead = join("ahead", true);
	await waitFor(() => welcomed(ahead), "the guest ahead was never welcomed");
	const ask = host.requestGuestUi({ kind: "select", title: "pick one", options: [{ label: "yes" }] });
	if (!ask) throw new Error("the host had no writable peer to ask");

	const waiting = join("waiting", true);
	await helloCount(2);
	expect(complete(ahead)).toBe(false);
	expect(waiting.frames.filter(frame => frame.t === "welcome" || frame.t === "ui-request")).toEqual([]);
	expect(seen.notices.filter(notice => notice.includes("waiting joined"))).toEqual([]);
	expect(seen.participantCounts.filter(count => count > 2)).toEqual([]);

	const request = () => waiting.frames.find(frame => frame.t === "ui-request");
	await drainUntil(hostWs, () => request() !== undefined, "the waiting guest was never welcomed", 20_000);
	expect(entryIds(waiting)).toEqual(ENTRY_IDS);
	expect(seen.notices.filter(notice => notice.includes("waiting joined"))).toHaveLength(1);

	// It joined as a writer: its answer settles the ask it was handed with the welcome.
	const frame = request();
	if (frame?.t !== "ui-request") throw new Error("unreachable");
	waiting.socket.send({ t: "ui-response", reqId: frame.request.reqId, value: "yes" });
	expect(await ask).toEqual({ kind: "answered", value: "yes" });
}, 60_000);

it("welcomes waiting guests in turn after the one ahead leaves, skipping one that left too", async () => {
	const { join, seen, hostWs, helloCount } = await shareLargeSession();
	const ahead = join("ahead", true);
	await waitFor(() => welcomed(ahead), "the guest ahead was never welcomed");
	const waiting: TestGuest[] = [];
	for (const name of ["gone", "second", "third"]) {
		waiting.push(join(name, true));
		await helloCount(1 + waiting.length);
	}
	const [gone, second, third] = waiting as [TestGuest, TestGuest, TestGuest];
	gone.socket.close();
	ahead.socket.close();

	await drainUntil(hostWs, () => complete(second), "the second guest was never welcomed", 20_000);
	await drainUntil(hostWs, () => complete(third), "the third guest was never welcomed", 20_000);
	expect(entryIds(second)).toEqual(ENTRY_IDS);
	expect(entryIds(third)).toEqual(ENTRY_IDS);
	expect(seen.notices.filter(notice => notice.includes("joined"))).toEqual([
		expect.stringContaining("ahead"),
		expect.stringContaining("second"),
		expect.stringContaining("third"),
	]);
}, 60_000);

it("keeps a join waiting through a session transition that rolls back", async () => {
	const { ctx, join, hostWs, helloCount } = await shareLargeSession();
	const ahead = join("ahead", true);
	await waitFor(() => welcomed(ahead), "the guest ahead was never welcomed");
	const waiting = join("waiting", true);
	await helloCount(2);

	const transition = Promise.withResolvers<void>();
	let transitioning = true;
	let held = false;
	Object.defineProperty(ctx.session, "isSessionTransitioning", { get: () => transitioning });
	ctx.session.waitForSessionTransition = () => {
		held = true;
		return transition.promise;
	};
	await drainUntil(
		hostWs,
		() => held && complete(ahead),
		"the host never held the waiting join for the transition",
		20_000,
	);
	expect(waiting.frames.filter(frame => frame.t === "welcome" || frame.t === "error")).toEqual([]);

	transitioning = false;
	transition.resolve();
	await drainUntil(hostWs, () => complete(waiting), "the waiting guest was never welcomed", 20_000);
	expect(entryIds(waiting)).toEqual(ENTRY_IDS);
}, 60_000);

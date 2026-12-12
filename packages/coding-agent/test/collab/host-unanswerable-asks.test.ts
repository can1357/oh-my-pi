/**
 * Contract: an ask the host started has to end. A `ui-request` the queue refuses
 * leaves nobody able to answer, and the caller awaits `requestGuestUi` with no
 * timeout of its own, so the registration settles rather than waits; only a peer
 * that was handed the ask may answer it.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import { COLLAB_PROTO } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { cleanupCollab, drainUntil, hostFixture, onCleanup, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { HIGH_WATER_MARK, instrumentRelay, makeSnapshot, waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

/** A host whose only writer joined and whose transport stalled with that guest's snapshot still queued. */
async function stalledHost() {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const { ctx, seen } = hostFixture(makeSnapshot());
	const { host, join, writeToken } = await startHost(ctx);
	const guest = join("answerer", true);
	await waitFor(() => seen.notices.some(notice => notice.includes("joined the collab session")), "never welcomed");
	await waitFor(() => probe.hostSocket().bufferedAmount >= HIGH_WATER_MARK, "the host transport never stalled");
	return { host, seen, guest, writeToken, hostWs: probe.hostSocket() };
}

/**
 * Make the queue refuse the `nth` `ui-request` handed to it, or every one. The host
 * sends asks pre-encoded, and anything over the replication cap never reaches the
 * queue, so a refusal is forced here rather than provoked by size.
 */
function refuseUiRequests(nth?: number): void {
	const real = CollabSocket.prototype.send;
	let uiRequests = 0;
	const spy = spyOn(CollabSocket.prototype, "send").mockImplementation(function (this: CollabSocket, frame, peer) {
		const t = typeof frame === "string" ? JSON.parse(frame).t : frame.t;
		if (t === "ui-request" && (++uiRequests === nth || nth === undefined)) return false;
		return real.call(this, frame, peer);
	});
	onCleanup(() => spy.mockRestore());
}

it("settles a guest ask the queue refused instead of awaiting an answer", async () => {
	installInMemoryRelay();
	const { ctx, seen } = hostFixture(makeSnapshot());
	const { host, join } = await startHost(ctx);
	join("answerer", true);
	await waitFor(() => seen.notices.some(notice => notice.includes("answerer joined")), "answerer never joined");
	refuseUiRequests();
	const pending = host.requestGuestUi({ kind: "select", title: "pick one", options: [{ label: "yes" }] });
	if (!pending) throw new Error("host did not offer the ask");
	expect(await pending).toEqual({ kind: "unavailable" });
}, 30_000);

it("re-poses a shed guest's asks when it rejoins instead of settling them", async () => {
	const { host, seen, guest, writeToken, hostWs } = await stalledHost();
	// Past the peer's share: the queue takes the first of these behind the stalled
	// snapshot and then sheds the peer holding the lot.
	const asks = Array.from({ length: 40 }, (_, i) => {
		const ask = host.requestGuestUi({ kind: "select", title: `ask ${i}`, options: [{ label: "yes" }] });
		if (!ask) throw new Error(`host stopped offering asks to the writable guest at ${i}`);
		return ask;
	});
	await waitFor(() => seen.notices.some(notice => notice.includes("fell too far behind")), "guest never shed");
	expect(guest.frames.filter(frame => frame.t === "ui-request")).toEqual([]);
	expect(host.participants.filter(p => p.role === "guest")).toEqual([]);

	// The shed guest was the only writer, and a shed guest rejoins: the ask it held
	// waits for that rather than settling, and the rejoin's welcome re-poses it.
	let settled: unknown;
	void asks[0]!.then(result => {
		settled = result;
	});
	guest.socket.send({ t: "hello", proto: COLLAB_PROTO, name: "answerer", writeToken });
	await drainUntil(
		hostWs,
		() => guest.frames.some(frame => frame.t === "ui-request" && frame.request.title === "ask 0"),
		"the rejoined guest was never re-posed the ask it held",
	);
	expect(settled).toBeUndefined();
}, 30_000);

it("ignores an answer from a writer the ask was never delivered to", async () => {
	installInMemoryRelay();
	const { ctx, seen } = hostFixture(makeSnapshot());
	const { host, join } = await startHost(ctx);
	const holder = join("holder", true);
	await waitFor(() => seen.notices.some(notice => notice.includes("holder joined")), "holder never joined");
	const outsider = join("outsider", true);
	await waitFor(() => seen.notices.some(notice => notice.includes("outsider joined")), "outsider never joined");

	// The queue refuses the outsider's copy: peers are served in join order, so
	// the second `ui-request` addressed is the outsider's.
	refuseUiRequests(2);

	const ask = host.requestGuestUi({ kind: "select", title: "pick one", options: [{ label: "a" }, { label: "b" }] });
	if (!ask) throw new Error("host did not offer the ask");
	await waitFor(() => holder.frames.some(frame => frame.t === "ui-request"), "holder never received the dialog");
	const request = holder.frames.find(frame => frame.t === "ui-request");
	if (request?.t !== "ui-request") throw new Error("expected a ui-request");
	expect(outsider.frames.some(frame => frame.t === "ui-request")).toBe(false);

	let settled: unknown;
	void ask.then(result => {
		settled = result;
	});
	const { reqId } = request.request;
	outsider.socket.send({ t: "ui-response", reqId, value: "b" });
	// Ordered barrier: the host acknowledges an unknown reqId with `ui-request-end`.
	const sentinel = reqId + 1_000;
	outsider.socket.send({ t: "ui-response", reqId: sentinel, value: undefined });
	await waitFor(
		() => outsider.frames.some(frame => frame.t === "ui-request-end" && frame.reqId === sentinel),
		"host never processed the outsider's answers",
	);
	await Bun.sleep(0);
	expect(settled).toBeUndefined();

	holder.socket.send({ t: "ui-response", reqId, value: "a" });
	expect(await ask).toEqual({ kind: "answered", value: "a" });
}, 30_000);

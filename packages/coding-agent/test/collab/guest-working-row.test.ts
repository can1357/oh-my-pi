/**
 * A guest's working row is the host's run: it stays while the run is open, streaming or not, and its
 * times read right however far the two machines' clocks are apart.
 */
import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import { activeMsAt } from "@oh-my-pi/pi-coding-agent/session/active-time-clock";
import type { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { WorkingRows } from "../../src/modes/interactive/working";
import type { WorkingKind } from "../../src/modes/types";
import { StatusHudModel } from "../../src/ui/dock";
import { hostContext, joinRawGuest, runDeferred, scriptedRoom, startHost } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const MINUTE = 60_000;

beforeEach(() => {
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "mkdir").mockResolvedValue(undefined);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});
afterEach(async () => {
	await runDeferred();
	vi.restoreAllMocks();
	uninstallInMemoryRelay();
});

const idle = {
	isStreaming: false,
	queuedMessageCount: 0,
	sessionName: "host session",
	cwd: "/tmp",
	participants: [{ name: "Host", role: "host" as const }],
};

/** A guest whose status row is the real one, joined to a host in `state` whose clock runs `ahead` ms ahead. */
async function guestRow(state: object, ahead?: number) {
	const sent = (over: object) => ({
		state: { ...idle, ...over },
		...(ahead !== undefined && { sentAt: Date.now() + ahead }),
	});
	const status = new StatusHudModel();
	let guest: CollabGuestLink | undefined;
	const rows = new WorkingRows({
		status,
		interruptKey: () => "escape",
		accentTitle: () => undefined,
		shimmer: () => "classic",
		trailer: () => undefined,
		run: () => guest?.state ?? {},
		timeOrigin: () => "both",
		retryHintWanted: () => false,
		retryKey: () => "f5",
	});
	const room = await scriptedRoom({
		ctx: {
			setCollabGuest: (joined?: CollabGuestLink) => {
				guest = joined;
			},
			ensureWorkingRow: () => rows.ensureTurn(),
			clearWorking: (kind?: WorkingKind) => rows.clear(kind),
		},
		welcome: sent(state),
	});
	return {
		room,
		/** The ages the row shows, or undefined without one. */
		ages: () => {
			const shown = status.row.peek();
			if (shown?.kind !== "working") return undefined;
			const { startedAt, runStartedAt } = shown.spec;
			return [startedAt, runStartedAt].map(
				at => at !== undefined && Math.max(0, Math.round((Date.now() - at) / 1000)),
			);
		},
		spec: () => status.row.peek(),
		/** Milliseconds the host's session worked so far, as Time spent reads it. */
		workedMs: () => {
			const time = guest?.state?.activeTime;
			return time && activeMsAt(time, Date.now());
		},
		async report(over: object) {
			room.send({ t: "state", ...sent(over) } as CollabFrame);
			await room.barrier();
		},
	};
}

/** Host times `minutes` ago on a clock `ahead` ms ahead of this one. */
const hostAgo = (minutes: number, ahead = 0) => Date.now() + ahead - minutes * MINUTE;

it("keeps the row while the host's run waits for background work between two responses", async () => {
	const run = { runStartedAt: hostAgo(20), lastPromptAt: hostAgo(5) };
	const guest = await guestRow({ ...run, isStreaming: true });
	expect(guest.ages()).toEqual([5 * 60, 20 * 60]);
	const shown = guest.spec();

	await guest.report(run);
	expect(guest.spec()).toBe(shown);
	await guest.report({ ...run, isStreaming: true });
	expect(guest.spec()).toBe(shown);
	await guest.report({});
	expect(guest.ages()).toBeUndefined();
});

it("shows the row of a run that is waiting when the guest joins", async () => {
	const guest = await guestRow({ runStartedAt: hostAgo(20), lastPromptAt: hostAgo(5) });
	expect(guest.ages()).toEqual([5 * 60, 20 * 60]);
});

it.each([7 * MINUTE, -7 * MINUTE])("counts from the host's times when its clock is %p ms ahead", async ahead => {
	const run = { isStreaming: true, runStartedAt: hostAgo(20, ahead), lastPromptAt: hostAgo(5, ahead) };
	const guest = await guestRow(run, ahead);
	expect(guest.ages()).toEqual([5 * 60, 20 * 60]);

	// The same times again do not draw the row again.
	const shown = guest.spec();
	await guest.report(run);
	expect(guest.spec()).toBe(shown);

	await guest.report({ ...run, lastPromptAt: hostAgo(0, ahead) });
	expect(guest.ages()).toEqual([0, 20 * 60]);
});

it.each([7 * MINUTE, -7 * MINUTE])("times the host's open wait when its clock is %p ms ahead", async ahead => {
	const run = { isStreaming: true, runStartedAt: hostAgo(20, ahead), lastPromptAt: hostAgo(5, ahead) };
	const guest = await guestRow({ ...run, userWaits: { ms: MINUTE, since: hostAgo(2, ahead) } }, ahead);
	expect(guest.ages()).toEqual([2 * 60, 20 * 60]);

	await guest.report({ ...run, userWaits: { ms: 3 * MINUTE } });
	expect(guest.ages()).toEqual([2 * 60, 20 * 60]);
});

it.each([7 * MINUTE, -7 * MINUTE])("reads the host's time spent when its clock is %p ms ahead", async ahead => {
	const run = { isStreaming: true, runStartedAt: hostAgo(2, ahead) };
	const guest = await guestRow({ ...run, activeTime: { ms: 3 * MINUTE, since: hostAgo(2, ahead) } }, ahead);
	expect(Math.round(guest.workedMs()! / 1000)).toBe(5 * 60);

	await guest.report({ activeTime: { ms: 6 * MINUTE } });
	expect(guest.workedMs()).toBe(6 * MINUTE);
});

it("takes an older host's times as they are", async () => {
	const guest = await guestRow({ isStreaming: true, runStartedAt: hostAgo(20), lastPromptAt: hostAgo(5) });
	expect(guest.ages()).toEqual([5 * 60, 20 * 60]);
});

it("a host sends its clock with the welcome and every state", async () => {
	const listeners: ((event: object) => void)[] = [];
	const ctx = hostContext({
		session: {
			subscribe: (listener: (event: object) => void) => {
				listeners.push(listener);
				return () => {};
			},
		},
	});
	const host = await startHost(ctx);
	const state = Promise.withResolvers<CollabFrame>();
	const guest = await joinRawGuest(host.link, { onFrame: frame => frame.t === "state" && state.resolve(frame) });
	const before = Date.now();
	const welcome = await guest.expect("welcome");
	expect(Math.abs(before - (welcome.sentAt ?? 0))).toBeLessThan(MINUTE);
	Object.assign(ctx.session, { queuedMessageCount: 1 });
	for (const listener of listeners) listener({ type: "turn_start" });
	const frame = await state.promise;
	expect(frame.t === "state" && Math.abs(before - (frame.sentAt ?? 0))).toBeLessThan(MINUTE);
});

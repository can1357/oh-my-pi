import { afterEach, expect, test, vi } from "bun:test";
import {
	USER_TURN_HOLD_MS,
	USER_TURN_MAX_HOLD_MS,
	USER_TURN_STALE_MS,
	UserTurnGate,
} from "../../src/live/user-turn-gate";

afterEach(() => vi.useRealTimers());

function gate() {
	vi.useFakeTimers();
	const released: string[] = [];
	return { gate: new UserTurnGate<string>(item => released.push(item)), released };
}

test("releases at once while the user is quiet", () => {
	const { gate: g, released } = gate();
	g.submit("a");
	expect(released).toEqual(["a"]);
});

test("holds while the user speaks and releases in order after the turn ends plus the hold", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	g.submit("b");
	vi.advanceTimersByTime(USER_TURN_STALE_MS - 1);
	g.speaking();
	vi.advanceTimersByTime(USER_TURN_STALE_MS - 1);
	g.turnDone();
	vi.advanceTimersByTime(USER_TURN_HOLD_MS - 1);
	expect(released).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(released).toEqual(["a", "b"]);
	g.submit("c");
	expect(released).toEqual(["a", "b", "c"]);
});

test("new words during the hold keep holding until the next turn ends", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	g.turnDone();
	vi.advanceTimersByTime(USER_TURN_HOLD_MS - 100);
	g.speaking();
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	expect(released).toEqual([]);
	g.turnDone();
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	expect(released).toEqual(["a"]);
});

test("releases after the stale interval when no turn end arrives", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	vi.advanceTimersByTime(USER_TURN_STALE_MS - 1);
	expect(released).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(released).toEqual(["a"]);
	expect(g.open).toBe(false);
});

test("caps the hold while the user keeps speaking, then holds again", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	for (let elapsed = 0; elapsed < USER_TURN_MAX_HOLD_MS - 1000; elapsed += 1000) {
		vi.advanceTimersByTime(1000);
		g.speaking();
	}
	g.submit("b");
	expect(released).toEqual([]);
	vi.advanceTimersByTime(1000);
	expect(released).toEqual(["a", "b"]);
	g.speaking();
	g.submit("c");
	expect(released).toEqual(["a", "b"]);
	vi.advanceTimersByTime(USER_TURN_STALE_MS);
	expect(released).toEqual(["a", "b", "c"]);
});

test("dispose drops held items and releases nothing later", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	g.dispose();
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
	expect(released).toEqual([]);
});

function quietGate() {
	vi.useFakeTimers();
	const released: string[] = [];
	const state = { busy: false };
	const g = new UserTurnGate<string>(
		item => released.push(item),
		() => state.busy,
	);
	return { gate: g, released, state };
}

test("a quiet-waiting item is held while the voice speaks and released by recheck", () => {
	const { gate: g, released, state } = quietGate();
	state.busy = true;
	g.submit("a", { waitForQuiet: true });
	g.submit("plain");
	expect(released).toEqual([]);
	g.recheck();
	expect(released).toEqual([]);
	state.busy = false;
	g.recheck();
	expect(released).toEqual(["a", "plain"]);
});

test("a plain item does not wait for the voice", () => {
	const { gate: g, released, state } = quietGate();
	state.busy = true;
	g.submit("a");
	expect(released).toEqual(["a"]);
});

test("nothing overtakes a held quiet-waiting item, even after the user's turn ended", () => {
	const { gate: g, released, state } = quietGate();
	g.speaking();
	g.submit("update", { waitForQuiet: true });
	state.busy = true;
	g.turnDone();
	vi.advanceTimersByTime(USER_TURN_HOLD_MS);
	expect(released).toEqual([]);
	g.submit("result");
	expect(released).toEqual([]);
	state.busy = false;
	g.recheck();
	expect(released).toEqual(["update", "result"]);
});

test("recheck keeps holding while the user's turn is open", () => {
	const { gate: g, released } = quietGate();
	g.speaking();
	g.submit("a", { waitForQuiet: true });
	g.recheck();
	expect(released).toEqual([]);
	vi.advanceTimersByTime(USER_TURN_STALE_MS);
	expect(released).toEqual(["a"]);
});

test("the cap releases a quiet-waiting item although the voice keeps speaking", () => {
	const { gate: g, released, state } = quietGate();
	state.busy = true;
	g.submit("a", { waitForQuiet: true });
	vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS - 1);
	expect(released).toEqual([]);
	vi.advanceTimersByTime(1);
	expect(released).toEqual(["a"]);
});

test("rewrite replaces held items in place, drops some and keeps the order", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	g.submit("b");
	g.submit("c");
	g.rewrite(held => {
		if (held.item === "b") return undefined;
		return { item: held.item.toUpperCase(), waitForQuiet: false };
	});
	vi.advanceTimersByTime(USER_TURN_STALE_MS);
	expect(released).toEqual(["A", "C"]);
});

test("rewrite that empties the queue cancels the cap", () => {
	const { gate: g, released } = gate();
	g.speaking();
	g.submit("a");
	g.rewrite(() => undefined);
	for (let elapsed = 0; elapsed < USER_TURN_MAX_HOLD_MS - 1000; elapsed += 1000) {
		vi.advanceTimersByTime(1000);
		g.speaking();
	}
	g.submit("b");
	// The first item's cap would fire here; the new item has its own full hold.
	vi.advanceTimersByTime(1000);
	expect(released).toEqual([]);
});

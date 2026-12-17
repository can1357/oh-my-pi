/**
 * The mutex lines above the editor: their line cap, what is cut first, the
 * bounds on text a stranger wrote, and following `mutex.enabled`. The room's
 * unit runs in this process (see test/fixtures/coord-room.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "../../src/config/settings";
import { mutexListing } from "../../src/coord/format";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import type { CoordState } from "../../src/coord/protocol";
import { cfgMutexEnabled } from "../../src/coord/settings";
import { coordWidgetLines, watchCoordWidget } from "../../src/coord/widget";
import { MAX_WIDGET_LINES } from "../../src/ui/dock/widgets";
import { TRUNCATE_LENGTHS } from "../../src/utils/render-utils";
import { LocalCoordRoom } from "../fixtures/coord-room";
import { delivered } from "../fixtures/local-module-daemon";

/** Text only: what the widget says, not how it is coloured or spaced. */
const plain = { fg: (_color: string, text: string) => text };

const hold = (pid: number, since = 1_000) => ({ pid, agent: "Main", since });
const stateOf = (parts: Pick<CoordState, "mutexes" | "instances">): CoordState => parts as CoordState;

function widget(state: CoordState, self: number, maxLines?: number): string[] {
	return coordWidgetLines(state, self, plain, { now: 5_000, maxLines, show: { mutex: true, motion: false } });
}

describe("mutex widget", () => {
	it("draws one line per mutex with its holder, age and reason", () => {
		const state = stateOf({
			instances: [{ pid: 200, title: "deploy run" }],
			mutexes: [
				{
					name: "gpu",
					holder: { ...hold(100), reason: "benchmark" },
					waiters: [{ pid: 200, agent: "Main", since: 2_000 }],
				},
			],
		});
		expect(widget(state, 100)).toEqual(["mutex gpu this session 4s: benchmark  1 waiting: deploy run"]);
	});

	describe("within the dock's line cap", () => {
		const others = "abcdefgh".split("").map(name => ({ name, holder: hold(200), waiters: [] }));

		it("shows four mutexes of other sessions and names /mutex for the rest", () => {
			const lines = widget(stateOf({ instances: [], mutexes: others }), 100);
			expect(lines).toHaveLength(5);
			expect(lines.at(-1)).toMatch(/4 more.*\/mutex/);
		});

		it("gives each mutex of this session a line however many others there are", () => {
			const mine = ["a", "b", "c", "d", "e", "f"].map(name => ({
				name: `mine-${name}`,
				holder: hold(100),
				waiters: [],
			}));
			const lines = widget(stateOf({ instances: [], mutexes: [...mine, ...others] }), 100);
			for (const held of mine) expect(lines.some(line => line.includes(held.name))).toBe(true);
			expect(lines.some(line => line.includes("mutex a "))).toBe(false);
			expect(lines.length).toBeLessThanOrEqual(MAX_WIDGET_LINES);
			expect(lines.at(-1)).toMatch(/more.*\/mutex/);
		});

		it("keeps this session's mutexes ahead of the others when the cap is short", () => {
			const mine = { name: "mine", holder: hold(100), waiters: [] };
			const lines = widget(stateOf({ instances: [], mutexes: [...others.slice(0, 3), mine] }), 100, 3);
			expect(lines).toHaveLength(3);
			expect(lines.some(line => line.includes("mutex mine"))).toBe(true);
			expect(lines.at(-1)).toMatch(/2 more.*\/mutex/);
		});

		it("draws everything when it fits", () => {
			const lines = widget(stateOf({ instances: [], mutexes: others.slice(0, 3) }), 100, 3);
			expect(lines).toHaveLength(3);
			expect(lines.join("\n")).not.toContain("more");
		});
	});

	describe("bounding what a stranger wrote", () => {
		it("cuts a session title wherever it is named", () => {
			const title = "x".repeat(300);
			const titled = stateOf({
				instances: [
					{ pid: 200, title },
					{ pid: 600, title },
				],
				mutexes: [{ name: "gpu", holder: hold(200), waiters: [{ pid: 600, agent: "Main", since: 1_200 }] }],
			});
			const text = widget(titled, 100).join("\n");
			expect(text).toContain("xxxx");
			expect(text).not.toContain("x".repeat(TRUNCATE_LENGTHS.TITLE + 1));
			expect(mutexListing(titled, { pid: 100, agent: "Main" })).not.toContain(
				"x".repeat(TRUNCATE_LENGTHS.TITLE + 1),
			);
		});

		it("cuts a reason on a character boundary, never inside an emoji", () => {
			const reason = "🙂".repeat(100);
			const state = stateOf({
				instances: [],
				mutexes: [{ name: "gpu", holder: { ...hold(200), reason }, waiters: [] }],
			});
			const line = widget(state, 100)[0]!;
			expect(line).toContain("🙂");
			expect(line.isWellFormed()).toBe(true);
			expect(line).toEndWith("…");
			expect(line).not.toContain("🙂".repeat(TRUNCATE_LENGTHS.SHORT));
		});
	});
});

describe("the widget follows mutex.enabled", () => {
	let room: LocalCoordRoom;
	const links: CoordLink[] = [];

	async function session(pid: number): Promise<CoordLink> {
		const link = new CoordLink({ connect: async () => room.as(pid), pid, replyMs: 200 });
		links.push(link);
		link.announce({ title: `session ${pid}` });
		await link.ready();
		return link;
	}

	beforeEach(() => {
		room = new LocalCoordRoom();
	});

	afterEach(() => {
		setCoordLinkForTests(undefined);
		for (const link of links.splice(0)) link.stop();
	});

	it("appears when the setting is turned on mid-session, and goes when it is turned off", async () => {
		const holder = await session(100);
		const self = await session(200);
		await holder.acquire("gpu", "Main");
		await delivered();
		const settings = Settings.isolated();
		const drawn = { lines: undefined as readonly string[] | undefined };
		const host = {
			setHookWidget: (_key: string, content: readonly string[] | undefined) => {
				drawn.lines = content;
			},
		};
		const unwatch = watchCoordWidget(host, settings, self, () => plain);
		try {
			expect(drawn.lines).toBeUndefined();
			cfgMutexEnabled.set(settings, true);
			await delivered();
			expect(drawn.lines?.join("\n")).toContain("gpu");
			cfgMutexEnabled.override(settings, false);
			await delivered();
			expect(drawn.lines).toBeUndefined();
		} finally {
			unwatch();
		}
	});
});

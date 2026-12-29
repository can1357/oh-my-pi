/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Conformance of the terminal backend to the Elastic Speculative Slots
 * protocol (https://stencil.so/blog/harness-playbook/elastic-slots.pdf).
 *
 * Tests tagged ES-nn encode a finding of the conformance review: the
 * counterexample it found, which the backend must keep handling.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { For, type Signal, signal } from "@oh-my-pi/pi-tui";
import type { FramePlan, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { anchoredRows } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { createSurface, isSettled, type Surface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { duplicated, Vt, type VtOptions } from "../driver-output/vt";
import { FakeDriver, lines } from "../helpers/ttui1";

/** A backend driver over the real frame writer and a terminal emulator. */
class VtDriver extends FakeDriver {
	readonly vt: Vt;

	constructor(options: VtOptions = {}) {
		super();
		this.vt = new Vt({
			canReplay: () => true,
			...options,
			onInvalidate: request => {
				if (request === "replay") this.replay();
				super.resize(this.vt.term.columns, this.vt.term.rows);
			},
		});
		this.columns = this.vt.term.columns;
		this.rows = this.vt.term.rows;
	}
	override async stop(): Promise<void> {
		this.vt.writer.stop();
	}
	override present(frame: FramePlan): number | undefined {
		return this.vt.present(frame);
	}
	override resize(columns: number, rows: number): void {
		this.vt.resize(columns, rows);
		super.resize(columns, rows);
	}
	override replaysOnResize(): boolean {
		return this.vt.writer.replaysOnWidthChange();
	}
	override resetDisplay(): void {
		this.vt.writer.resetDisplay();
	}
}

/** Backends a test started: stopped, and their surfaces disposed, after it. */
const started: { backend: TermBackend; surface: Surface }[] = [];
afterEach(() => {
	for (const { backend, surface } of started.splice(0)) {
		backend.stop();
		surface.dispose();
	}
	vi.useRealTimers();
});

interface SetupOptions {
	readonly separator?: number;
	readonly dock?: () => unknown;
}

function mount<D extends TerminalDriver>(driver: D, main: () => unknown, options: SetupOptions = {}) {
	const surface = createSurface(() => ({
		main: main() as never,
		...(options.dock ? { dock: options.dock() as never } : {}),
	}));
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => PLAIN_THEME,
		separator: () => options.separator ?? 0,
	});
	backend.start();
	started.push({ backend, surface });
	return { driver, surface, backend };
}

const setup = (main: () => unknown, options?: SetupOptions) => mount(new FakeDriver(), main, options);

/** A FakeDriver whose resizes keep history at its old width. */
function preserving(columns = 20): FakeDriver {
	const driver = new FakeDriver();
	driver.columns = columns;
	driver.replays = false;
	return driver;
}

const dock = () => <rows key="dock" lines={["dock"]} />;

/** A paragraph of 35 cells: two rows at 20 columns, one at 60. */
const paragraph = (n: number): string => `p${n} ${"word ".repeat(7)}`.trim();
const PARAGRAPHS = [1, 2, 3, 4, 5, 6].map(paragraph);

/** The leading `p<n>` marks of the rows that start a paragraph. */
const marks = (rows: readonly string[]): string[] => rows.filter(row => /^p\d/.test(row)).map(row => row.slice(0, 2));

/** What `Host.stop()` does (host.ts): flush the transcript, stop the backend, hand the terminal back. */
async function stopLikeHost(backend: TermBackend, driver: VtDriver): Promise<void> {
	backend.flush();
	backend.stop();
	await driver.stop();
}

describe("exactly-once in-order ledger (ECH, Lemma 4.6, Corollary 4.14)", () => {
	// Create extends the block order only at its end (§3.1); the backend takes the committed
	// *prefix* of `main` as the frontier, so a block inserted above committed blocks makes every
	// committed block after it live again, and the retire loop writes them a second time.
	it("ES-01 never writes a committed block twice when a block is inserted above the frontier", () => {
		const inserted = signal(false);
		const { driver, surface, backend } = setup(() => [
			() => (inserted() ? <rows key="x" lines={["x0"]} /> : null),
			<rows key="a" lines={lines("a", 4)} />,
			<rows key="b" lines={lines("b", 4)} />,
			<rows key="c" lines={lines("c", 5)} />,
		]);
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		// `a` retired whole, `b` gave up the rows that do not fit.
		expect(driver.history).toEqual([...lines("a", 4), "b0", "b1", "b2"]);

		inserted.set(true);
		settle(surface.main()[0]!);
		backend.renderNow();
		backend.renderNow();
		expect(duplicated(driver.history)).toEqual([]);
		expect(duplicated(driver.transcript)).toEqual([]);
	});

	// The coding agent's header rebuild (`#syncHeaderExtras`): the retired header block is removed
	// (Transcript.remove → replayHistory) and a new one inserted under the welcome card.
	it("ES-01 never writes a committed block twice after a retired block is replaced above the frontier", () => {
		const header = signal("h1");
		const { driver, surface, backend } = setup(() => [
			<rows key="w" lines={["w0"]} />,
			() => <rows key={header()} lines={[`${header()}.0`]} />,
			<rows key="a" lines={lines("a", 4)} />,
			<rows key="b" lines={lines("b", 4)} />,
			<rows key="c" lines={lines("c", 5)} />,
		]);
		for (const node of surface.main().slice(0, 4)) settle(node);
		backend.renderNow();
		expect(driver.history).toEqual(["w0", "h1.0", ...lines("a", 4), "b0", "b1", "b2"]);

		header.set("h2");
		driver.replay();
		settle(surface.main()[1]!);
		backend.renderNow();
		backend.renderNow();
		expect(duplicated(driver.transcript)).toEqual([]);
	});

	// ES-02 — resize logical-neutrality (Theorem 4.16(v)): e is a count of semantic rows. The backend
	// counted rows painted at the emission width and kept the number when the width changed without a
	// replay (`preserve`, in-place resize): at the new width it skipped the wrong rows.
	// ES-21 — a history prefix is carried to another width by its words (`remapEmitted`). A token the old
	// width broke across rows (a URL, a path, a long compound) is two "words" there and one here: the
	// mapping stopped at its row, and everything from that row on was shown and written a second time.
	it.each([
		{ name: "ES-02 widening", from: 20, to: 60, head: [] as string[] },
		{ name: "ES-02 narrowing", from: 60, to: 20, head: [] as string[] },
		{
			name: "ES-21 a URL longer than the row",
			from: 20,
			to: 60,
			head: [`See https://example.com/alpha/${"a".repeat(30)}/omega for details.`],
		},
		{
			name: "ES-21 a compound word longer than the row",
			from: 20,
			to: 60,
			head: ["Use the long-hyphenated-compound-word-here option."],
		},
	])(
		"$name keeps a streaming head's emitted prefix exact across a width change without replay",
		({ from, to, head }) => {
			const text = signal([...head, ...PARAGRAPHS].join("\n\n"));
			const stream = signal(true);
			const driver = preserving(from);
			const { surface, backend } = mount(driver, () => <md key="answer" text={text} stream={stream} />);
			backend.renderNow();
			// History keeps its width on a resize here, so the head goes whole.
			expect(marks(driver.history)).toContain("p1");

			driver.resize(to, 6);
			backend.renderNow();
			text.set(`${text()}\n\n${paragraph(7)}\n\n${paragraph(8)}`);
			backend.renderNow();
			stream.set(false);
			settle(surface.main()[0]!);
			backend.renderNow();
			backend.flush();
			expect(marks(driver.history)).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"]);
		},
	);

	// A history batch is prepared once and offered until acknowledged; nothing re-renders it when
	// the width changes meanwhile, so the writer cuts its rows to the new width.
	it("ES-05 renders a pending history batch at the width it is written at", () => {
		const driver = new FakeDriver();
		driver.columns = 30;
		const { surface, backend } = mount(driver, () => [
			<md key="a" text="alpha beta gamma delta epsilon zeta eta theta" />,
			<rows key="c" lines={lines("c", 6)} />,
		]);
		driver.ack = false;
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(driver.frames.at(-1)!.history?.rows.length).toBe(2);

		driver.resize(12, 6);
		driver.ack = true;
		backend.renderNow();
		expect(driver.history.length).toBeGreaterThan(0);
		expect(driver.history.filter(row => row.length > 12)).toEqual([]);
	});

	it("keeps content live when only its separator overflows under preserve mode", () => {
		const driver = preserving();
		const { surface, backend } = mount(
			driver,
			() => [<rows lines={["Earlier"]} />, <rows lines={lines("card", 6)} />],
			{ separator: 1 },
		);
		const [earlier, card] = surface.main();
		settle(earlier!);
		settle(card!);
		backend.renderNow();
		expect(driver.history).toEqual(["Earlier", ""]);
		expect(driver.viewport).toEqual(lines("card", 6));
		expect(backend.contentInHistory(card!)).toBe(false);

		driver.resize(20, 5);
		backend.renderNow();
		expect(driver.history).toEqual(["Earlier", "", ...lines("card", 6)]);
		expect(backend.contentInHistory(card!)).toBe(true);
	});

	it.each([
		["head", 5],
		["whole card", 7],
	] as const)("writes the latest card output when a deferred batch held its %s", (_, laterRows) => {
		const output = signal("sample");
		const { driver, backend, surface } = setup(() => [
			<rows lines={() => lines(output(), 3)} />,
			<rows lines={lines("later", laterRows)} />,
		]);
		const card = surface.main()[0]!;
		driver.ack = false;
		settle(card);
		backend.renderNow();
		expect(driver.history).toEqual([]);
		expect(backend.contentInHistory(card)).toBe(false);

		output.set("final");
		driver.ack = true;
		backend.renderNow();
		expect(driver.transcript).toEqual([...lines("final", 3), ...lines("later", laterRows).slice(-6)]);
		expect(backend.contentInHistory(card)).toBe(true);
	});

	it("keeps a card live when the tail pressing it goes away before a deferred batch is written", () => {
		const later = signal(true);
		const { driver, backend, surface } = setup(() => [
			<rows key="card" lines={lines("card", 3)} />,
			() => (later() ? <rows key="later" lines={lines("later", 5)} /> : null),
		]);
		const card = surface.main()[0]!;
		driver.ack = false;
		settle(card);
		backend.renderNow();

		later.set(false);
		driver.ack = true;
		backend.renderNow();
		expect(driver.history).toEqual([]);
		expect(driver.viewport).toEqual(lines("card", 3));
		expect(backend.contentInHistory(card)).toBe(false);
	});

	it("does not count an empty block committed between others as content in history", () => {
		const { backend, surface } = setup(() => [
			<rows key="a" lines={lines("a", 4)} />,
			<rows key="empty" lines={[]} />,
			<rows key="b" lines={lines("b", 4)} />,
			<rows key="c" lines={lines("c", 5)} />,
		]);
		const [a, empty, b] = surface.main();
		for (const node of [a!, empty!, b!]) settle(node);
		backend.renderNow();
		expect(backend.retired(empty!)).toBe(true);
		expect(backend.contentInHistory(a!)).toBe(true);
		expect(backend.contentInHistory(empty!)).toBe(false);
		expect(backend.contentInHistory(b!)).toBe(true);
	});
});

describe("append-only contract of the stable head (§2.4, Lemma 4.6(i))", () => {
	/**
	 * The first row reported stable that later text changed, as `document` arrives one character at
	 * a time. A blank separator row that goes away with its tail is tolerated (the backend shows
	 * nothing for it).
	 */
	function firstBrokenStableRow(document: string, width: number): string | undefined {
		const history: string[] = [];
		for (let end = 1; end <= document.length; end++) {
			const frame = renderMarkdownFrame(document.slice(0, end), width, { theme: PLAIN_THEME, stream: true });
			const rows = frame.rows.map(row => stripEscapes(row).trimEnd());
			for (let row = 0; row < history.length; row++) {
				if (rows[row] === history[row] || (row >= rows.length && history[row] === "")) continue;
				return `row ${row}: ${JSON.stringify(history[row])} became ${JSON.stringify(rows[row])}`;
			}
			for (let row = history.length; row < frame.stable; row++) history.push(rows[row]!);
		}
		return undefined;
	}

	it.each([
		[
			"ES-03",
			"a reference definition arriving after its links",
			"See [the docs][1] here.\n\nSecond.\n\n[1]: https://example.com/a/long/url\n\nThird.\n\nFourth.\n",
		],
		["ES-03", "a loose ordered list taking its next item", "1. one\n\n   continued\n\n2. two\n\nEnd\n"],
		["ES-03", "display math holding a blank line", "$$\nx = 1\n\ny = 2\n$$\n\nafter\n"],
		["ES-03", "indented code continuing after a blank line", "para\n\n    code\n\n    more code\n\nend\n"],
		["ES-03", "a code line growing into a longer closing fence", "```ts\nconst a = 1;\n``\n````\n\nafter\n"],
		["ES-03", "a code line that only starts like a closing fence", "```ts\nconst a = 1;\n```x\nconst b = 2;\n```\n"],
		// A definition right under another block (no blank line) drops the settled count to 0: the whole
		// document, the rows reported stable included, is drawn with every reference resolved.
		[
			"ES-16",
			"a definition right under a paragraph",
			"See [ref][1] here.\n\nSecond.\n\nSources:\n[1]: http://one.example\n\nmore\n",
		],
	])("%s never changes a row it reported stable: %s", (_, __, document) => {
		expect(firstBrokenStableRow(document, 40)).toBeUndefined();
	});

	it("ES-03 writes no paragraph twice when a reference definition arrives", () => {
		const head = [
			"See [the docs][1] and [more of the docs][1] for all the details here.",
			"Second paragraph.",
			"Third paragraph.",
			"Fourth paragraph.",
			"Fifth paragraph.",
		].join("\n\n");
		const text = signal(head);
		const { driver, surface, backend } = setup(() => <md key="answer" text={text} stream />);
		driver.rows = 3;
		backend.renderNow();
		expect(driver.history).toContain("Second paragraph.");

		text.set(`${head}\n\n[1]: https://example.com/a/very/long/url\n\nSixth paragraph.\n\nSeventh.`);
		backend.renderNow();
		settle(surface.main()[0]!);
		backend.renderNow();
		backend.renderNow();
		expect(duplicated(driver.transcript.filter(row => row.endsWith("paragraph.")))).toEqual([]);
	});

	it("ES-03 loses no list item whose marker was still arriving", () => {
		const text = signal("1. one\n\n   continued\n\n2");
		const { driver, surface, backend } = setup(() => [
			<md key="answer" text={text} stream />,
			<rows key="tool" lines={lines("t", 3)} />,
		]);
		driver.rows = 4;
		backend.renderNow();

		text.set("1. one\n\n   continued\n\n2. two\n\nEnd");
		backend.renderNow();
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(driver.transcript).toContain("2. two");
	});

	// The backend's own check keeps the ledger exact when a head takes its stable rows back.
	it("ES-16 writes every paragraph once when a stable head changes under history", () => {
		const body = ["See [ref][1] here.", ...[1, 2, 3, 4].map(paragraph)].join("\n\n");
		const tail = "\n\nSources:\n[1]: http://one.example\n";
		const text = signal(body);
		const stream = signal(true);
		const { driver, surface, backend } = setup(() => <md key="answer" text={text} stream={stream} />);
		backend.renderNow();
		expect(driver.history.length).toBeGreaterThan(0);
		for (let end = 1; end <= tail.length; end++) {
			text.set(body + tail.slice(0, end));
			backend.renderNow();
		}
		stream.set(false);
		settle(surface.main()[0]!);
		backend.renderNow();
		backend.renderNow();
		const words = driver.transcript.filter(row => /^(See|p\d|Sources)/.test(row)).map(row => row.split(" ")[0]);
		expect(words).toEqual(["See", "p1", "p2", "p3", "p4", "Sources:"]);
	});

	// #13676: a fenced code block streamed taller than the screen showed none of its early lines,
	// on screen or in scrollback, until the block ended. Models often open the fence right under
	// their intro, with no blank line between them.
	it.each(["Intro.\n\n", "Intro.\n"])(
		"moves the finished lines of a fenced code block into history while it streams (%j)",
		intro => {
			const code = lines("const v", 30);
			const text = signal(`${intro}\`\`\`ts\n`);
			const { driver, backend } = setup(() => <md key="answer" text={text} stream />);
			for (const line of code) {
				text.set(`${text()}${line}\n`);
				backend.renderNow();
			}
			const reachable = driver.transcript.map(row => row.trim()).filter(row => row.startsWith("const v"));
			expect(reachable).toEqual(code);
		},
	);

	// ES-11: AppendStable is enabled only while D > h (§3.4): the separator rows written with the head's
	// first rows relieve pressure too, and are not counted. ES-17: the head always gave up one row, also
	// when the separator written with it already made room.
	it.each([
		// 2 + 1 + 9 rows in 6: once `a`, the separator and "one", "", "two" left, the rest fits.
		{
			name: "ES-11 streams no stable row beyond the row pressure",
			rows: 6,
			history: ["a0", "a1", "", "one", "", "two"],
		},
		// 2 + 1 + 9 rows in 9: `a` and the separator leave, the nine rows of the answer fit.
		{
			name: "ES-17 streams no stable row when the separator alone relieves the pressure",
			rows: 9,
			history: ["a0", "a1", ""],
		},
	])("$name", ({ rows, history }) => {
		const text = signal("one\n\ntwo\n\nthree\n\nfour\n\nfive");
		const { driver, surface, backend } = setup(
			() => [<rows key="a" lines={lines("a", 2)} />, <md key="answer" text={text} stream />],
			{ separator: 1 },
		);
		driver.rows = rows;
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(driver.history).toEqual([...history]);
		expect(driver.viewport.length).toBe(rows);
	});
});

describe("replay (§3.6, Lemma 4.11, RS)", () => {
	// A resize or reset arriving during an unfinished replay invalidates the prepared frame
	// (prep′ := false). The backend keeps the batch it prepared for the first request.
	it("ES-05 prepares the replay again when the display is lost again before it was written", () => {
		const removed = signal(false);
		const { driver, surface, backend } = setup(() => [
			<md key="a" text="alpha beta gamma delta epsilon zeta eta theta" />,
			() => (removed() ? null : <rows key="b" lines={lines("b", 3)} />),
			<rows key="c" lines={lines("c", 6)} />,
		]);
		for (const node of surface.main().slice(0, 2)) settle(node);
		backend.renderNow();
		expect(driver.history).toEqual(["alpha beta gamma", "delta epsilon zeta", "eta theta", "b0", "b1", "b2"]);

		driver.ack = false;
		driver.replay();
		backend.renderNow();
		expect(driver.frames.at(-1)!.history?.kind).toBe("replay");
		// Not written yet: the terminal gets wider, a retired block is removed, the display is reset again.
		driver.resize(40, 6);
		removed.set(true);
		driver.replay();
		driver.ack = true;
		backend.renderNow();
		expect(driver.history).not.toContain("b0");
		expect(driver.history[0]).toBe("alpha beta gamma delta epsilon zeta eta");
	});

	// The replay frame is C(c) followed by the head's emitted prefix (Definition 2.13); the backend
	// forgot the emitted count instead and the prefix was in neither history nor the viewport.
	it("ES-07 replays the emitted prefix of the streaming head", () => {
		const { driver, backend } = setup(() => <md key="answer" text={"one\n\ntwo\n\nthree\n\nfour"} stream />);
		driver.rows = 4;
		backend.renderNow();
		expect(driver.history).toEqual(["one", "", "two"]);

		driver.replay();
		backend.renderNow();
		expect(driver.frames.at(-1)!.history?.kind).toBe("replay");
		expect(driver.transcript).toContain("one");
		expect(driver.transcript).toContain("two");
	});

	// What `Host.suspend()` does (host.ts) around an external editor: the display is reset while the
	// backend is stopped and listens to nothing, so the cleared history was never replayed.
	it("ES-13 replays history after a suspend", async () => {
		vi.useFakeTimers();
		const driver = new VtDriver({ rows: 6 });
		const { surface, backend } = mount(
			driver,
			() => [<rows key="a" lines={lines("a", 8)} />, <rows key="b" lines={lines("b", 3)} />],
			{ dock },
		);
		const retired = () => driver.vt.transcript().filter(row => row.startsWith("a"));
		settle(surface.main()[0]!);
		backend.renderNow();
		expect(retired()).toEqual(lines("a", 8));

		backend.renderNow();
		backend.stop();
		await driver.stop();
		driver.vt.term.write("editor output\r\n");
		driver.vt.writer.start({ row: driver.vt.term.cursor.y, col: driver.vt.term.cursor.x });
		driver.resetDisplay();
		backend.start();
		vi.runAllTimers();
		expect(retired()).toEqual(lines("a", 8));
	});

	// The frontier check sees blocks that left the committed prefix, not ones that changed places in it.
	it("ES-15 replays when committed blocks change places", () => {
		const order = signal(["a", "b", "c"]);
		const nodes: Readonly<Record<string, unknown>> = {
			a: <rows key="a" lines={lines("a", 4)} />,
			b: <rows key="b" lines={lines("b", 4)} />,
			c: <rows key="c" lines={lines("c", 6)} />,
		};
		const { driver, surface, backend } = setup(() => () => order().map(key => nodes[key]));
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		expect(driver.history).toEqual([...lines("a", 4), ...lines("b", 4)]);

		order.set(["b", "a", "c"]);
		backend.renderNow();
		backend.renderNow();
		expect(driver.history).toEqual([...lines("b", 4), ...lines("a", 4)]);
	});

	// A block with rows in history no longer matches them at another width, so every frame of a
	// resize the driver has not settled (it takes no history meanwhile) painted the whole ledger anew.
	it("ES-19 does not prepare the ledger again for every frame of an unsettled resize", () => {
		const driver = new FakeDriver();
		driver.columns = 40;
		const { surface, backend } = mount(driver, () => [
			...Array.from({ length: 30 }, (_, i) => <md key={`h${i}`} text={`entry ${i}`} />),
			<md key="last" text={PARAGRAPHS.join("\n\n")} />,
		]);
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		backend.renderNow();

		driver.ack = false;
		const offered = new Set<number>();
		for (let columns = 41; columns <= 50; columns++) {
			driver.resize(columns, 6);
			backend.renderNow();
			const history = driver.frames.at(-1)!.history;
			if (history?.kind === "replay") offered.add(history.id);
		}
		expect(offered.size).toBeLessThanOrEqual(2);
	});
});

describe("progress (§4.8: weak fairness of RetireSuccess and AppendStable)", () => {
	// A frame that carries a replay computes no retirement, and nothing scheduled a frame after
	// its acknowledgement: finalized rows above the viewport stayed out of history until some
	// unrelated event painted again.
	it("ES-06 retires a finalized block under row pressure after a replay was written", () => {
		vi.useFakeTimers();
		const { driver, surface, backend } = setup(() => [
			<rows key="a" lines={lines("a", 5)} />,
			<rows key="b" lines={lines("b", 5)} />,
		]);
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		expect(driver.history).toEqual(lines("a", 4));

		// A settled resize under `rebuild`: fewer rows, history replayed.
		driver.rows = 3;
		driver.replay();
		vi.runAllTimers();
		expect(driver.transcript).toEqual([...lines("a", 5), ...lines("b", 5)]);
	});

	it("ES-06 retires what became eligible while a batch waited for its acknowledgement", () => {
		vi.useFakeTimers();
		const { driver, surface, backend } = setup(() =>
			["a", "b", "c"].map(key => <rows key={key} lines={lines(key, 5)} />),
		);
		const [a, b] = surface.main();
		settle(a!);
		driver.ack = false;
		backend.renderNow();
		settle(b!);
		backend.renderNow();
		driver.ack = true;
		backend.renderNow();
		vi.runAllTimers();
		expect(driver.transcript).toEqual([...lines("a", 5), ...lines("b", 5), ...lines("c", 5)]);
	});
});

describe("shutdown (§3.7)", () => {
	// BeginGracefulShutdown freezes every live block and flushes; GracefulExit needs c = γ.
	it("ES-09 leaves every row of the transcript in the terminal on a graceful stop", async () => {
		const driver = new VtDriver({ rows: 6 });
		const { backend } = mount(driver, () => [<rows key="a" lines={lines("a", 10)} />]);
		backend.renderNow();
		await stopLikeHost(backend, driver);
		expect(driver.vt.transcript()).toEqual(lines("a", 10));
	});

	it("ES-09 writes a pending batch and the viewport when stopped during a resize", async () => {
		const driver = new VtDriver({ rows: 6 });
		const { surface, backend } = mount(driver, () => [
			<rows key="a" lines={lines("a", 4)} />,
			<rows key="b" lines={lines("b", 4)} />,
		]);
		backend.renderNow();
		driver.resize(20, 5);
		settle(surface.main()[0]!);
		backend.renderNow();
		await stopLikeHost(backend, driver);
		const transcript = driver.vt.transcript();
		for (const row of lines("a", 4)) expect(transcript).toContain(row);
		expect(transcript.slice(-2)).toEqual(["b2", "b3"]);
	});
});

describe("live geometry (§2.6, Theorem 4.2)", () => {
	// Definition 2.10(1), a visible active block owns at least one row: covered in backend.test.tsx
	// ("keeps the dock at the bottom once the viewport filled the screen").
	// Theorem 4.2(iii): under overflow the first row is the summary of everything older; it counts only
	// blocks with rows (ES-18).
	it.each([
		{
			name: "ES-10 summarizes the active blocks that do not fit",
			rows: 3,
			sizes: [1, 1, 1, 1, 1],
			view: ["⋯ 3 more running", "k3", "k4"],
		},
		{
			name: "ES-18 counts only blocks with rows in the summary",
			rows: 1,
			sizes: [0, 2, 2],
			view: ["⋯ 2 more running"],
		},
	])("$name", ({ rows, sizes, view }) => {
		const { driver, backend } = setup(() =>
			sizes.map((size, i) => <rows key={`k${i}`} lines={size === 1 ? [`k${i}`] : lines(`k${i}.`, size)} />),
		);
		driver.rows = rows;
		backend.renderNow();
		expect(driver.viewport).toEqual([...view]);
	});

	// Theorem 4.2(ii): no room for the transcript at all is still well defined.
	it("degrades to no live rows when the dock takes the whole screen", () => {
		const driver = new FakeDriver();
		driver.rows = 2;
		const { surface, backend } = mount(
			driver,
			() => [<rows key="a" lines={lines("a", 3)} />, <rows key="b" lines={lines("b", 2)} />],
			{ dock: () => <rows key="dock" lines={lines("d", 4)} /> },
		);
		expect(driver.history).toEqual([]);
		expect(driver.viewport).toEqual(lines("d", 4));
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		expect(driver.history).toEqual([...lines("a", 3), ...lines("b", 2)]);
		expect(driver.viewport).toEqual(lines("d", 4));
	});
});

interface Scenario {
	readonly sync: boolean;
	readonly policy: "preserve" | "rebuild";
	/** Resize while the session runs: taller, or to another width. */
	readonly resize: "none" | "grow" | "width";
}

interface LiveBlock {
	readonly key: string;
	readonly rows: Signal<string[]>;
}

/**
 * A random session of mutable blocks over the frame writer and an emulator:
 * blocks are added, rewritten and settled in any order, the terminal resizes,
 * and at the end everything settles. Returns what the terminal holds and what
 * the transcript is.
 */
async function session(start: number, scenario: Scenario): Promise<{ actual: string[]; expected: string[] }> {
	let seed = start;
	const random = (n: number): number => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
	let rows = 4 + (start % 7);
	let columns = 30;
	const driver = new VtDriver({ rows, columns, sync: scenario.sync, resizeScrollback: scenario.policy });
	const blocks = signal<LiveBlock[]>([]);
	const { surface, backend } = mount(
		driver,
		() => <For each={blocks}>{block => <rows key={block.key} lines={block.rows} />}</For>,
		{ dock },
	);
	for (let step = 0; step < 120; step++) {
		const action = random(10);
		const list = blocks();
		const nodes = surface.main();
		const live = list.filter((_, index) => !isSettled(nodes[index]!));
		if (action < 2 || list.length === 0) {
			const key = `k${list.length}`;
			blocks.set([...list, { key, rows: signal(lines(`${key}.`, 1 + random(4))) }]);
		} else if (action < 6 && live.length > 0) {
			const block = live[random(live.length)]!;
			const current = block.rows();
			if (random(4) === 0 && current.length > 1) block.rows.set(current.slice(0, -1));
			else block.rows.set([...current, `${block.key}.${current.length}+${step}`]);
		} else if (action < 9 && live.length > 0) {
			settle(nodes[list.indexOf(live[random(live.length)]!)]!);
		} else if (action === 9 && scenario.resize !== "none") {
			if (scenario.resize === "grow") rows++;
			else columns = columns === 30 ? 40 : 30;
			driver.resize(columns, rows);
			backend.renderNow();
			await driver.vt.settle();
		}
		backend.renderNow();
	}
	for (const node of surface.main()) settle(node);
	backend.renderNow();
	backend.renderNow();
	await stopLikeHost(backend, driver);
	return {
		actual: driver.vt.transcript().filter(row => row !== ""),
		expected: [...blocks().flatMap(block => block.rows()), "dock"],
	};
}

describe("ordinary retirement through the frame writer (Lemma 4.8, Corollary 4.9)", () => {
	it.each<Scenario>([
		{ sync: true, policy: "preserve", resize: "none" },
		{ sync: false, policy: "preserve", resize: "none" },
		{ sync: false, policy: "preserve", resize: "grow" },
		{ sync: true, policy: "rebuild", resize: "width" },
		{ sync: false, policy: "rebuild", resize: "width" },
	])("holds every finalized row exactly once and in order (sync $sync, $policy, resize $resize)", async scenario => {
		for (const seed of [7919, 15_838, 31_676, 47_514, 104_729, 209_458]) {
			const { actual, expected } = await session(seed, scenario);
			expect(actual).toEqual(expected);
		}
	});
});

// Counterexamples of the re-review (after the ES-01…ES-11 fixes) and the final look (after ES-12…ES-20).
describe("re-review", () => {
	// ED: e > 0 only for the head c+1. A block with rows in history (a streaming head, or a settled
	// block retired row by row) is not in the committed set: a block inserted right above it must still
	// replay, or its rows are written in the middle of the other block's.
	it("ES-12 writes a block inserted above a partly retired block before that block's rows", () => {
		const inserted = signal(false);
		const { driver, surface, backend } = setup(() => [
			<rows key="a" lines={lines("a", 4)} />,
			() => (inserted() ? <rows key="x" lines={["x0"]} /> : null),
			<rows key="b" lines={lines("b", 4)} />,
			<rows key="c" lines={lines("c", 5)} />,
		]);
		for (const node of surface.main()) settle(node);
		backend.renderNow();

		inserted.set(true);
		settle(surface.main()[1]!);
		backend.renderNow();
		backend.renderNow();
		expect(driver.transcript).toEqual([...lines("a", 4), "x0", ...lines("b", 4), ...lines("c", 5)]);
	});

	it("ES-12 writes a block inserted above a streaming head before the head's rows", () => {
		const inserted = signal(false);
		const { driver, surface, backend } = setup(() => [
			() => (inserted() ? <rows key="x" lines={["x0"]} /> : null),
			<md key="answer" text={PARAGRAPHS.join("\n\n")} stream />,
		]);
		backend.renderNow();
		expect(marks(driver.history)).toContain("p1");

		inserted.set(true);
		settle(surface.main()[0]!);
		backend.renderNow();
		backend.renderNow();
		const order = driver.transcript.filter(row => /^(x|p)\d/.test(row)).map(row => row.slice(0, 2));
		expect(order).toEqual(["x0", "p1", "p2", "p3", "p4", "p5", "p6"]);
	});

	/** The paragraph marks and the count of their `word`s in what the terminal holds. */
	const tokens = (driver: VtDriver) => {
		const all = driver.vt.transcript().flatMap(row => row.trim().split(/\s+/));
		return { marks: all.filter(token => /^p\d$/.test(token)), words: all.filter(token => token === "word").length };
	};

	// Resize (Preserve) must not replay (Table 2). Any block with part of its rows in history forced
	// one on a width change, so `preserve` (and in-place resize) cleared scrollback like `rebuild`.
	it("ES-20 preserve: a width change leaves native history alone", async () => {
		const driver = new VtDriver({ rows: 6, columns: 20, shell: ["$ shell"], resizeScrollback: "preserve" });
		const { surface, backend } = mount(
			driver,
			() => [1, 2, 3, 4, 5].map(n => <md key={`p${n}`} text={paragraph(n)} />),
			{ dock },
		);
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		backend.renderNow();
		expect(driver.vt.scrollback()).toContain("$ shell");

		const mark = driver.vt.writes.length;
		driver.resize(44, 6);
		backend.renderNow();
		await driver.vt.settle();
		backend.renderNow();
		backend.renderNow();
		await stopLikeHost(backend, driver);
		expect(driver.vt.since(mark)).not.toContain("\x1b[3J");
		expect(driver.vt.transcript()).toContain("$ shell");
		expect(tokens(driver)).toEqual({ marks: ["p1", "p2", "p3", "p4", "p5"], words: 35 });
	});

	// Under `rebuild` the writer replays when a burst *ends* at another width. Frames composed at a
	// width the burst only passed through remapped the prefix (dropping the row it cuts through); back
	// at the first width nothing replayed, and that row, still in scrollback, was written again.
	it("ES-22 writes no row twice when a resize burst returns to its first width", async () => {
		const driver = new VtDriver({ rows: 5, columns: 20, resizeScrollback: "rebuild" });
		const { surface, backend } = mount(driver, () => <md key="answer" text={PARAGRAPHS.join("\n\n")} />, { dock });
		settle(surface.main()[0]!);
		backend.renderNow();
		backend.renderNow();

		driver.resize(27, 5);
		backend.renderNow();
		driver.resize(20, 5);
		backend.renderNow();
		await driver.vt.settle();
		backend.renderNow();
		await stopLikeHost(backend, driver);
		expect(tokens(driver)).toEqual({ marks: ["p1", "p2", "p3", "p4", "p5", "p6"], words: 42 });
	});

	// Before the shrink the viewport holds the image's draw row intact (its first row is still on
	// screen), or already cut (that row scrolled off): either way the pushed rows are not written twice.
	it.each([
		{ live: "intact", rows: 8, shrunk: 5, tail: ["t0", "t1", "t2", "t3"] },
		{ live: "cut", rows: 6, shrunk: 4, tail: ["t0", "t1", "t2"] },
	])(
		"preserve: skips an image draw row a height shrink pushed when the cut image retires ($live)",
		async ({ rows, shrunk, tail }) => {
			defineRolePainter("rows", "test.resize-cut-image", node => ({
				rows: (node.props() as { lines: readonly string[] }).lines,
				stable: 3,
			}));
			const image = anchoredRows("\x1b]1337;File=inline=1;width=2;height=3:AA==\x07", 3);
			const driver = new VtDriver({ rows, columns: 20, resizeScrollback: "preserve" });
			const { surface, backend } = mount(
				driver,
				() => <rows key="reply" role="test.resize-cut-image" lines={["h0", "h1", ...image, ...tail]} />,
				{ dock },
			);
			const transcript = ["h0", "h1", "", "", "", ...tail, "dock"];
			expect(driver.vt.transcript()).toEqual(transcript);
			// The shrink pushes the live reserved row and draw row into native scrollback.
			driver.resize(20, shrunk);
			backend.renderNow();
			await driver.vt.settle();
			backend.renderNow();
			// Their retirement cuts the image, but must not write the pushed rows again.
			settle(surface.main()[0]!);
			backend.renderNow();
			expect(driver.vt.transcript()).toEqual(transcript);
			backend.stop();
			await driver.stop();
		},
	);
});

describe("prompt marks on replay", () => {
	it("drops the marks of a replay still waiting to be written once the prompt stops marking", () => {
		const zones = signal(true);
		const key = {};
		defineRolePainter("rows", "test.prompt-mark", node => {
			const rows = (node.props() as { lines: readonly string[] }).lines;
			return zones()
				? { rows, historyMark: { key, row: 0, before: "\x1b]133;A\x07", after: "\x1b]133;B\x07" } }
				: { rows };
		});
		const { driver, surface, backend } = setup(() => [
			<rows key="prompt" role="test.prompt-mark" lines={["prompt"]} />,
			<rows key="reply" lines={lines("r", 8)} />,
		]);
		for (const node of surface.main()) settle(node);
		backend.renderNow();
		expect(driver.history[0]).toBe("prompt");

		// The replay is offered with the prompt marked again, but the terminal does not take it yet.
		driver.ack = false;
		driver.replay();
		backend.renderNow();
		const offered = driver.frames.findLast(frame => frame.history?.kind === "replay");
		expect(offered?.history?.marks).toHaveLength(1);

		zones.set(false);
		driver.ack = true;
		backend.renderNow();
		const written = driver.frames.findLast(frame => frame.history?.kind === "replay");
		expect(written).not.toBe(offered);
		expect(written?.history?.marks).toBeUndefined();
		expect(driver.history[0]).toBe("prompt");
	});
});

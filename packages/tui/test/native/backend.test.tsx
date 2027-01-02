/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it } from "bun:test";
import {
	createSurface,
	For,
	type JSXNode,
	type Reveal,
	type ScrollRequest,
	Show,
	type Signal,
	type Surface,
	type SurfaceTemplate,
	settle,
	signal,
	type UiEvent,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { CONPTY_CHUNK_BYTES } from "@oh-my-pi/pi-tui/driver/output/sink";
import { parseTspApc } from "@oh-my-pi/pi-tui/native/apc";
import {
	NativeBackend,
	type NativeBackendOptions,
	RESYNC_INTERVAL_MS,
	STALLED_ACK_MS,
} from "@oh-my-pi/pi-tui/native/backend";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { BLOB_REPLY_MS, TspConnection } from "@oh-my-pi/pi-tui/native/connection";
import { setLinkSchemes } from "@oh-my-pi/pi-tui/term/painters/md";
import type { TspEvent, TspOp } from "@oh-my-pi/pi-wire";
import { FakeTern, type FakeTernOptions, ManualClock, type ModelDocument, sha256 } from "./fake-tern";

interface Harness {
	readonly tern: FakeTern;
	readonly clock: ManualClock;
	readonly surface: Surface;
	readonly backend: NativeBackend;
	readonly connection: TspConnection;
	/** The terminal's model of the surface. */
	doc(): ModelDocument;
	/** Run due timers and deliver terminal input until quiet. */
	settle(): void;
	/** Ops of frames sent since the last call. */
	ops(): TspOp[];
	/** Make `change`, settle, and return the ops sent since the last {@link ops}. */
	run(change: () => void): TspOp[];
	/** Deliver terminal events and settle. */
	fire(...events: TspEvent[]): void;
	/** Press a key in the terminal and settle. */
	press(id: string, text?: string, raw?: string): void;
	/** Frames sent so far. */
	frames(): number;
}

const harnesses: Harness[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0)) {
		// No test leaves the terminal with a frame it refused.
		expect(h.tern.errors).toEqual([]);
		h.backend.dispose();
		h.connection.close();
		h.surface.dispose();
	}
});

async function mount(
	template: () => SurfaceTemplate,
	options: FakeTernOptions = {},
	backendOptions: Partial<NativeBackendOptions> = {},
): Promise<Harness> {
	const tern = new FakeTern(options);
	const clock = new ManualClock();
	const pending = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = (await pending)!;
	const surface = createSurface(template);
	const backend = new NativeBackend({ surface, id: "s:t", ...backendOptions });
	let seen = 0;
	const h: Harness = {
		tern,
		clock,
		surface,
		backend,
		connection,
		doc: () => tern.doc("s:t"),
		settle() {
			for (let i = 0; i < 20; i++) {
				clock.advance(0);
				tern.pump();
			}
		},
		ops() {
			const out = tern.opsSince(seen);
			seen = tern.frames.length;
			return out;
		},
		run(change) {
			change();
			h.settle();
			return h.ops();
		},
		fire(...events) {
			for (const event of events) tern.event(event);
			h.settle();
		},
		press(id, text, raw = text ?? "") {
			tern.input({ type: "key", key: { id, text, kind: "press", raw } });
			h.settle();
		},
		frames: () => tern.frames.length,
	};
	harnesses.push(h);
	backend.start(connection);
	h.settle();
	h.ops();
	return h;
}

const regions = (h: Harness) => ({
	main: h.doc().shape("main"),
	dock: h.doc().shape("dock"),
	layer: h.doc().shape("layer"),
});

/** An editor that applies its own edits to `text`. */
const selfEditing = (text: Signal<string>, ref: (node: UiNode) => void) => (
	<editor
		ref={ref}
		text={text}
		onEdit={e => {
			if (e.type === "edit") text.set(text().slice(0, e.from) + e.text + text().slice(e.to));
		}}
	/>
);

/** A focused self-editing composer under `main`, on a terminal granting one credit and acknowledging nothing itself. */
async function stalled(main: SurfaceTemplate["main"]) {
	const text = signal("");
	let field!: UiNode;
	const h = await mount(() => ({ main, dock: selfEditing(text, n => (field = n)) }), { credits: 1, autoAck: false });
	h.surface.focus(field);
	for (let i = 0; i < 2; i++) {
		h.tern.ackAll();
		h.settle();
	}
	return { h, field };
}

/** Ops that described settled `block` again and settled it, leaving its sibling `main/after` alone. */
function expectResettled(ops: TspOp[], block: string): void {
	expect(ops.at(-1)).toEqual(["settle", block]);
	expect(ops.some(op => op.length > 1 && op[1] === "main/after")).toBe(false);
}

const helloReply = (tern: FakeTern, hello: object) =>
	tern.input({
		type: "tsp",
		verb: "r",
		params: {},
		body: JSON.stringify({ r: "hello", v: 1, term: "tern", kinds: ["col"], ...hello }),
	});

describe("native handshake", () => {
	it("negotiates apc limit, credits, kinds and features from the hello reply", async () => {
		const tern = new FakeTern({ apc: 512, credits: 3, features: ["blobs"], kinds: ["col", "text"] });
		const pending = TspConnection.connect(tern, { clock: new ManualClock(), ver: "9" });
		expect(tern.sent("q")).toEqual([
			{ q: "hello", v: [1], app: "omp", features: ["edit", "undo", "send"], ver: "9" },
		]);
		tern.pump();
		const connection = (await pending)!;
		expect([connection.apcLimit, connection.credits]).toEqual([512, 3]);
		expect([connection.supports("text"), connection.supports("card"), connection.hasFeature("blobs")]).toEqual([
			true,
			false,
			true,
		]);
		connection.close();
	});

	it("chunks messages to fit one output write even when the terminal allows longer APC strings", async () => {
		const tern = new FakeTern({ apc: 1 << 20 });
		const pending = TspConnection.connect(tern, { clock: new ManualClock() });
		tern.pump();
		const connection = (await pending)!;
		const sent = tern.apc.length;
		connection.sendJson("f", { sf: "s:x", s: 1, ops: [["text", "t", "replace", "é".repeat(64 * 1024)]] });
		const chunks = tern.apc.slice(sent);
		expect(chunks.length).toBeGreaterThan(1);
		// `ESC _` and `ESC \` frame each chunk on the wire.
		for (const chunk of chunks) expect(Buffer.byteLength(chunk) + 4).toBeLessThanOrEqual(CONPTY_CHUNK_BYTES);
		connection.close();
	});

	it("resolves null when the terminal stays silent or speaks another version", async () => {
		const clock = new ManualClock();
		const silent = new FakeTern({ reply: false });
		const pending = TspConnection.connect(silent, { clock });
		silent.pump();
		clock.advance(300);
		expect(await pending).toBeNull();

		const future = new FakeTern({ version: 2 });
		const other = TspConnection.connect(future, { clock });
		future.pump();
		expect(await other).toBeNull();
	});

	it("gives up once the hello's batch settled without a reply, before the deadline", async () => {
		// A terminal without TSP answers the batch's DA1: rows must not wait out the deadline first.
		const silent = new FakeTern({ reply: false });
		let settled = (): void => {};
		let result: TspConnection | null | undefined;
		const pending = TspConnection.connect(silent, {
			clock: new ManualClock(),
			settled: listener => {
				settled = listener;
				return () => {};
			},
		});
		silent.pump();
		void pending.then(value => (result = value));
		await Promise.resolve();
		expect(result).toBeUndefined();
		settled();
		await Promise.resolve();
		expect(result).toBeNull();
	});

	it("works on an assumed hello at once and adopts the terminal's reply when it comes", () => {
		const tern = new FakeTern({ cols: 90 });
		const connection = TspConnection.assume(tern, new ManualClock());
		const settled: boolean[] = [];
		connection.onHello(confirmed => settled.push(confirmed));
		expect([connection.confirmation, connection.cols(), connection.hasFeature("blobs")]).toEqual([
			"assumed",
			90,
			true,
		]);
		// The terminal reported its width before the reply: that width outranks the reply's.
		tern.event({ ev: "resize", cols: 70 });
		helloReply(tern, { apc: 512, credits: 4, cols: 100, features: ["adopt"], hour12: true });
		tern.pump();
		expect(settled).toEqual([true]);
		expect(connection.confirmation).toBe("confirmed");
		expect([connection.apcLimit, connection.credits, connection.cols()]).toEqual([512, 4, 70]);
		expect([connection.hasFeature("blobs"), connection.hasFeature("adopt"), connection.hello.hour12]).toEqual([
			false,
			true,
			true,
		]);
		connection.close();

		const future = new FakeTern();
		const declined = TspConnection.assume(future, new ManualClock());
		declined.onHello(confirmed => settled.push(confirmed));
		helloReply(future, { v: 2, kinds: [] });
		future.pump();
		expect(settled).toEqual([true, false]);
		expect(declined.confirmation).toBe("unsupported");
		declined.close();
	});

	it("only listens when the driver sends the query itself", async () => {
		const tern = new FakeTern();
		const pending = TspConnection.connect(tern, { clock: new ManualClock(), queried: true });
		expect(tern.received).toEqual([]);
		tern.event({ ev: "ack", sf: "x", s: 1 });
		helloReply(tern, { term: "t" });
		tern.pump();
		const connection = await pending;
		expect(connection?.hello.term).toBe("t");
		connection?.close();
	});
});

describe("native reconciler", () => {
	it("describes the regions on open, then sends only changed props, null for a removed one", async () => {
		const tone = signal<"info" | "error" | undefined>("info");
		const spans = signal([{ t: "a" }]);
		const h = await mount(() => ({
			main: (
				<card title="Run" tone={tone}>
					<text spans={spans} />
				</card>
			),
			dock: <editor text="" />,
		}));
		expect(h.tern.sent("o")).toEqual([{ id: "s:t", mode: "inline" }]);
		expect(h.doc().tree("main")).toEqual({
			id: "main",
			k: "col",
			c: [
				{
					id: "main/0",
					k: "card",
					p: { title: "Run", tone: "info" },
					c: [{ id: "main/0/0", k: "text", p: { spans: [{ t: "a" }] } }],
				},
			],
		});
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "" } }]);
		expect(h.run(() => spans.set([{ t: "a" }]))).toEqual([]);
		expect(h.run(() => tone.set("error"))).toEqual([["set", "main/0", { tone: "error" }]]);
		expect(h.run(() => tone.set(undefined))).toEqual([["set", "main/0", { tone: null }]]);
		expect(h.doc().tree("main/0").p).toEqual({ title: "Run" });
	});

	it("inserts, removes and reorders keyed children with single add, del and move ops", async () => {
		const items = signal(["a", "b", "c", "d"]);
		const h = await mount(() => ({
			main: (
				<list>
					<For each={items}>{key => <item key={key} label={key} />}</For>
				</list>
			),
		}));
		const ids = () =>
			h
				.doc()
				.tree("main/0")
				.c?.map(c => c.id);
		expect(ids()).toEqual(["main/0/a", "main/0/b", "main/0/c", "main/0/d"]);
		expect(h.run(() => items.set(["d", "a", "b", "c"]))).toEqual([["move", "main/0/d", "main/0", "main/0/a"]]);
		expect(h.run(() => items.set(["d", "a", "x", "b", "c"]))).toEqual([
			["add", "main/0/x", "main/0", "main/0/b", { id: "main/0/x", k: "item", p: { label: "x" } }],
		]);
		expect(h.run(() => items.set(["d", "x", "b", "c"]))).toEqual([["del", "main/0/a"]]);
		const reversed = h.run(() => items.set(["c", "b", "x", "d"]));
		expect(reversed.map(op => op[0])).toEqual(["move", "move", "move"]);
		expect(ids()).toEqual(["main/0/c", "main/0/b", "main/0/x", "main/0/d"]);
	});

	it("gives a retired main node's wire id to its replacement, unless main shows another document", async () => {
		const value = signal("a");
		const h = await mount(() => ({ main: () => <text text={value()} /> }));
		// The same document: Tern keeps its place on the id.
		expect(h.run(() => value.set("b"))).toEqual([["text", "main/0", "replace", "b"]]);
		// Another document: Tern sees the old node go, as everything it held.
		expect(
			h.run(() => {
				value.set("c");
				h.backend.renew();
			}),
		).toEqual([
			["add", "main/0~1", "main", null, { id: "main/0~1", k: "text", p: { text: "c" } }],
			["del", "main/0"],
		]);
		// Only the frame it was asked for.
		expect(h.run(() => value.set("d"))).toEqual([["text", "main/0~1", "replace", "d"]]);
	});

	it("appends a growing text, splices a rewritten tail and replaces a text rewritten from its start", async () => {
		const text = signal("Hello");
		const h = await mount(() => ({ main: <md stream={true}>{text}</md> }));
		expect(h.run(() => text.set("Hello, wörld"))).toEqual([["text", "main/0", "append", ", wörld"]]);
		// A streaming link is sent closed; when the rest arrives only the tail is rewritten.
		h.run(() => text.set("see [docs](https://ex"));
		expect(h.run(() => text.set("see [docs](https://example.com) now"))).toEqual([
			["splice", "main/0", 21, 1, "ample.com) now"],
		]);
		expect(h.doc().tree("main/0").p).toEqual({ stream: true, text: "see [docs](https://example.com) now" });
		expect(h.run(() => text.set("Bye"))).toEqual([["text", "main/0", "replace", "Bye"]]);
		expect(h.doc().tree("main/0").p).toEqual({ stream: true, text: "Bye" });
	});

	it("splices whole emoji when a neighbour shares half of their surrogate pair", async () => {
		const text = signal("Thank you! 🙂😊");
		const h = await mount(() => ({ dock: <editor text={text} /> }));
		// 🙂, 😊 and 💜 share their first half; 🔥 and 🤥 share their second.
		expect(h.run(() => text.set("Thank you! 😊"))).toEqual([["splice", "dock/0", 11, 2, ""]]);
		for (const next of ["Thank you! 💜😊", "Thank you! 💜🔥", "Thank you! 💜🤥", "Thank you! 🤥"]) {
			h.run(() => text.set(next));
			expect(h.doc().tree("dock/0").p).toMatchObject({ text: next });
		}
	});

	it("holds a streaming md's partial table row until its line ends", async () => {
		const text = signal("| a | b |\n|---|---|\n| 1 | 2 |\n| 3");
		const h = await mount(() => ({ main: <md stream={true}>{text}</md> }));
		expect(h.doc().tree("main/0").p).toMatchObject({ text: "| a | b |\n|---|---|\n| 1 | 2 |\n" });
		expect(h.run(() => text.set(`${text()} | 4 |\n`))).toEqual([["text", "main/0", "append", "| 3 | 4 |\n"]]);
	});

	it("morphs a re-created node that moved up since it was first described", async () => {
		const before = signal(["x", "y", "z"]);
		const text = signal("a");
		const h = await mount(() => ({
			main: (
				<>
					<For each={before}>{t => <text text={t} />}</For>
					{() => (
						<col>
							<text text={text()} />
						</col>
					)}
				</>
			),
		}));
		// The col leaves index 3 for index 2, whose id `main/2` the block after `x` still holds.
		expect(h.run(() => before.set(["y", "z"]))).toEqual([["del", "main/0"]]);
		for (const next of ["ab", "abc"])
			expect(h.run(() => text.set(next))).toEqual([["text", "main/3/0", "append", next.slice(-1)]]);
	});

	it("re-adds a node whose kind changed under a fresh id, deleting the old one last", async () => {
		const code = signal(false);
		const h = await mount(() => ({ main: <col>{() => (code() ? <code text="x" /> : <text text="x" />)}</col> }));
		expect(h.run(() => code.set(true))).toEqual([
			["add", "main/0/0~1", "main/0", null, { id: "main/0/0~1", k: "code", p: { text: "x" } }],
			["del", "main/0/0"],
		]);
	});

	it("moves a node out of a deleted subtree before deleting the subtree", async () => {
		const leaf = <text key="leaf" text="kept" />;
		const inner = signal(true);
		const h = await mount(() => ({
			main: (
				<col>
					{() => (inner() ? <card key="box">{leaf}</card> : null)}
					<section key="dest">{() => (inner() ? null : leaf)}</section>
				</col>
			),
		}));
		expect(h.run(() => inner.set(false))).toEqual([
			["move", "main/0/box/leaf", "main/0/dest", null],
			["del", "main/0/box"],
		]);
	});

	it("skips unchanged subtrees without walking them", async () => {
		let keyReads = 0;
		const a = signal("a");
		const watched = () => {
			keyReads++;
			return "watched";
		};
		const h = await mount(() => ({
			main: (
				<col>
					<col>
						<text key={watched} text="static" />
					</col>
					<text>{a}</text>
				</col>
			),
		}));
		const before = keyReads;
		expect(h.run(() => a.set("b"))).toEqual([["text", "main/0/1", "replace", "b"]]);
		expect(keyReads).toBe(before);
	});

	it("settles a top-level main node, and describes it again when it changes after all", async () => {
		let node!: UiNode;
		const status = signal("running");
		const h = await mount(() => ({
			main: (
				<card ref={n => (node = n)} title={status}>
					<text>{status}</text>
				</card>
			),
		}));
		status.set("done");
		settle(node);
		h.settle();
		expect(h.ops()).toEqual([
			["set", "main/0", { title: "done" }],
			["text", "main/0/0", "replace", "done"],
			["settle", "main/0"],
		]);
		expect(h.run(() => {})).toEqual([]);
		const ops = h.run(() => status.set("changed after settle"));
		expect(ops.map(op => op.slice(0, 2))).toEqual([
			["del", "main/0"],
			["add", "main/0"],
			["settle", "main/0"],
		]);
		expect(h.doc().shape("main")).toEqual([
			{ k: "card", p: { title: "changed after settle" }, c: [{ k: "text", p: { text: "changed after settle" } }] },
		]);
		expect(h.doc().settled.has("main/0")).toBe(true);
	});

	it("keeps a finished card eligible for eviction when its last update replaces a nested child", async () => {
		const done = signal(false);
		let card!: UiNode;
		const h = await mount(() => ({
			main: (
				<card key="call" ref={node => (card = node)}>
					<col>{() => (done() ? <text>Result</text> : <button text="Cancel" />)}</col>
				</card>
			),
		}));
		const ops = h.run(() => {
			done.set(true);
			settle(card);
		});
		expect(h.doc().shape("main/call/0")).toEqual([{ k: "text", p: { text: "Result" } }]);
		expect(ops.at(-1)).toEqual(["settle", "main/call"]);
	});

	it("refreshes only the settled block that changed, then lets it settle again", async () => {
		let root!: UiNode;
		const folded = signal(true);
		const h = await mount(() => ({
			main: [
				<card key="details" ref={node => (root = node)}>
					<section key="fold" collapsible collapsed={folded} onToggle={value => folded.set(value)}>
						{() => !folded() && <md key="body" text="Full details" />}
					</section>
				</card>,
				<text key="after">Following message</text>,
			],
		}));
		h.run(() => settle(root));
		const doc = h.doc();
		const body = () => doc.nodes.get("main/details/fold/body")?.p.text;
		const toggle = (collapsed: boolean) => h.fire({ ev: "toggle", sf: "s:t", id: "main/details/fold", collapsed });
		for (const collapsed of [false, true]) {
			toggle(collapsed);
			expect(doc.nodes.get("main/details/fold")?.p.collapsed).toBe(collapsed);
			expect(body()).toBe(collapsed ? undefined : "Full details");
			expect(doc.tree("main").c?.map(node => node.id)).toEqual(["main/details", "main/after"]);
			expectResettled(h.ops(), "main/details");
		}
		toggle(true);
		expect(h.ops()).toEqual([]);
		// A change the app makes by itself (a display setting, a late result) reaches the block the same way.
		const ops = h.run(() => folded.set(false));
		expect(body()).toBe("Full details");
		expect(doc.tree("main").c?.map(node => node.id)).toEqual(["main/details", "main/after"]);
		expectResettled(ops, "main/details");
	});

	it("describes a settled block again on request, then settles it again", async () => {
		let inner!: UiNode;
		const view = signal("pseudo");
		const h = await mount(() => ({
			main: [
				<card key="call">
					<text key="view" ref={node => (inner = node)} text={view} />
				</card>,
				<text key="after">Following message</text>,
			],
		}));
		// Before it settles the block is watched: saying so changes nothing.
		expect(h.run(() => h.backend.redescribe(inner))).toEqual([]);
		h.run(() => settle(h.surface.main()[0]!));
		// A settled block follows its own changes; the request describes it again without one.
		expect(h.run(() => view.set("raw")).at(-1)).toEqual(["settle", "main/call"]);
		// Any node of the block names it.
		const ops = h.run(() => h.backend.redescribe(inner));
		expect(h.doc().nodes.get("main/call/view")?.p.text).toBe("raw");
		expect(
			h
				.doc()
				.tree("main")
				.c?.map(node => node.id),
		).toEqual(["main/call", "main/after"]);
		expectResettled(ops, "main/call");
	});

	it("sends a settled block again on request even when it describes the same", async () => {
		let inner!: UiNode;
		const h = await mount(() => ({
			main: [
				<card key="call">
					<text key="view" ref={node => (inner = node)} text="same" />
				</card>,
				<text key="after">Following message</text>,
			],
		}));
		h.run(() => settle(h.surface.main()[0]!));
		const ops = h.run(() => h.backend.redescribe(inner));
		expect(ops.some(op => op[0] === "add" && op[1] === "main/call")).toBe(true);
		expectResettled(ops, "main/call");
		expect(h.doc().nodes.get("main/call/view")?.p.text).toBe("same");
	});

	it("leaves a block that streamed, then settled, alone when rebuilt with the same description", async () => {
		const version = signal(0);
		const output = signal("partial");
		const h = await mount(() => ({
			main: () => {
				version();
				return [
					<card key="call" title="Run">
						<text key="out" text={output()} />
					</card>,
					<text key="after">Following message</text>,
				];
			},
		}));
		// Streams while live, then settles with its final text.
		h.run(() => output.set("final"));
		h.run(() => settle(h.surface.main()[0]!));
		expect(h.doc().nodes.get("main/call/out")?.p.text).toBe("final");
		// A rebuild (fork, transcript replay) describes it identically: Tern keeps what it holds.
		const ops = h.run(() => {
			version.update(n => n + 1);
			settle(h.surface.main()[0]!);
		});
		expect(ops.filter(op => op[1] === "main/call" || op[1]?.startsWith("main/call/"))).toEqual([]);
		expect(h.doc().settled.has("main/call")).toBe(true);
	});

	it("leaves a settled block rebuilt in place alone unless its description changed", async () => {
		const version = signal(0);
		let output = "a";
		const h = await mount(() => ({
			main: () => {
				version();
				return [
					<card key="call" title="Run">
						<text key="out" text={output} />
					</card>,
					<text key="after">Following message</text>,
				];
			},
		}));
		const rebuild = (): TspOp[] =>
			h.run(() => {
				version.update(n => n + 1);
				for (const node of h.surface.main()) settle(node);
			});
		rebuild();
		// The transcript rebuilt with the same history: Tern keeps the blocks it holds.
		expect(rebuild()).toEqual([]);
		output = "b";
		const ops = rebuild();
		expect(ops.map(op => op.slice(0, 2))).toEqual([
			["del", "main/call"],
			["add", "main/call"],
			["settle", "main/call"],
		]);
		expect(h.doc().nodes.get("main/call/out")?.p.text).toBe("b");
		expect(h.doc().settled.has("main/call")).toBe(true);
	});

	it("settles a finished block again after moving it, so it never blocks eviction", async () => {
		const row = (key: string) => <text key={key} ref={settle} text={key} />;
		const [a, b, c] = [row("a"), row("b"), row("c")];
		const order = signal([a, b, c]);
		const h = await mount(() => ({ main: () => order() }));
		const ops = h.run(() => order.set([c, a, b]));
		expect(ops).toEqual([
			["move", "main/c", "main", "main/a"],
			["settle", "main/c"],
		]);
		expect([...h.doc().settled].sort()).toEqual(["main/a", "main/b", "main/c"]);
	});

	it("settles rows that left their live wrapper for main, so they never block eviction", async () => {
		let wrapper!: UiNode;
		const block = (
			<card key="welcome" ref={node => (wrapper = node)}>
				<text key="a" text="a" />
				<text key="b" text="b" />
			</card>
		);
		const inline = signal(false);
		const h = await mount(() => ({ main: () => (inline() ? wrapper.children() : block) }));
		h.run(() => inline.set(true));
		expect([...h.doc().settled]).toEqual([]);
		h.run(() => {
			for (const row of wrapper.children()) settle(row);
		});
		expect([...h.doc().settled].sort()).toEqual(["main/welcome/a", "main/welcome/b"]);
	});

	it("leaves a moved block unsettled when a live one takes its place in the same frame", async () => {
		const live = signal(false);
		const row = (key: string, done = true) => <text key={key} ref={done ? settle : undefined} text={key} />;
		const h = await mount(() => ({
			main: () => (live() ? [row("c", false), row("a"), row("b")] : [row("a"), row("b"), row("c")]),
		}));
		h.run(() => live.set(true));
		expect(
			h
				.doc()
				.tree("main")
				.c?.map(node => node.id),
		).toEqual(["main/c", "main/a", "main/b"]);
		expect([...h.doc().settled].sort()).toEqual(["main/a", "main/b"]);
	});

	it("keeps a dirty settled block in place when wire props match, while still catching in-place nested mutations and later edits", async () => {
		const tick = signal(0);
		const msg = signal("steady");
		const lines = ["line-1"];
		let root!: UiNode;
		const h = await mount(() => ({
			main: (
				<card key="call" ref={n => (root = n)} term={() => ({ tick: tick() })}>
					<text key="msg" text={msg} />
					<rows key="out" lines={lines} />
				</card>
			),
		}));
		h.run(() => settle(root));

		// Terminal-only prop change dirties the settled watcher without changing the wire description.
		expect(h.run(() => tick.set(1))).toEqual([]);
		expect(h.doc().settled.has("main/call")).toBe(true);

		// Mutating a nested array prop in place must still be detected when the block is rechecked.
		const mutated = h.run(() => {
			lines.push("line-2");
			tick.set(2);
		});
		expect(mutated.map(op => op.slice(0, 2))).toEqual([
			["del", "main/call"],
			["add", "main/call"],
			["settle", "main/call"],
		]);
		expect(h.doc().nodes.get("main/call/out")?.p.lines).toEqual(["line-1", "line-2"]);

		// Keeping the block in place earlier must leave its block-wide watcher subscribed for later edits.
		expect(h.run(() => tick.set(3))).toEqual([]);
		const edited = h.run(() => msg.set("updated"));
		expect(edited.map(op => op.slice(0, 2))).toEqual([
			["del", "main/call"],
			["add", "main/call"],
			["settle", "main/call"],
		]);
		expect(h.doc().nodes.get("main/call/msg")?.p.text).toBe("updated");
	});

	it("still hoists and removes an overlay inside a settled block whose wire children stay unchanged", async () => {
		const open = signal(false);
		let root!: UiNode;
		const h = await mount(() => ({
			main: (
				<card key="call" ref={n => (root = n)}>
					<text key="body" text="steady" />
					{() =>
						open() ? (
							<overlay key="tip" head="Tip">
								<text text="hi" />
							</overlay>
						) : null
					}
				</card>
			),
		}));
		h.run(() => settle(root));

		const opened = h.run(() => open.set(true));
		expect(opened.some(op => op[1] === "main/call")).toBe(false);
		expect(h.doc().shape("layer")).toEqual([
			{ k: "overlay", p: { head: "Tip" }, c: [{ k: "text", p: { text: "hi" } }] },
		]);
		expect(h.doc().settled.has("main/call")).toBe(true);

		const closed = h.run(() => open.set(false));
		expect(closed.some(op => op[1] === "main/call")).toBe(false);
		expect(h.doc().shape("layer")).toEqual([]);
	});

	it("forgets a retention-evicted row without deleting it twice or using it as a live sibling", async () => {
		const prepend = signal(false);
		const keep = signal(true);
		const actions: string[] = [];
		let retained!: UiNode;
		const h = await mount(() => ({
			main: [
				() => (prepend() ? <text key="new">New</text> : null),
				<Show when={keep}>
					{() => (
						<card key="old" ref={node => (retained = node)} onAction={act => actions.push(act)}>
							<button key="copy" text="Copy" />
						</card>
					)}
				</Show>,
				<text key="last">Last</text>,
			],
		}));
		h.run(() => settle(retained));
		expect(h.doc().settled.has("main/old")).toBe(true);
		h.fire({ ev: "gone", sf: "another", ids: ["main/old"] });
		expect(h.backend.idOf(retained)).toBe("main/old");

		// Tern drops the entire settled subtree, reporting only its root.
		expect(h.doc().apply([["del", "main/old"]])).toEqual([]);
		h.fire(
			{ ev: "gone", sf: "s:t", ids: ["main/old"] },
			{ ev: "action", sf: "s:t", id: "main/old/copy", act: "copy" },
		);
		expect(h.backend.idOf(retained)).toBeUndefined();
		expect(actions).toEqual([]);
		h.run(() => prepend.set(true));
		expect(h.doc().shape("main")).toEqual([
			{ k: "text", p: { text: "New" } },
			{ k: "text", p: { text: "Last" } },
		]);
		h.run(() => keep.set(false));
	});

	it("waits for retention before replacing rows around a settled anchor", async () => {
		const old = <text key="old" ref={settle} text="Old" />;
		const anchor = <text key="anchor" ref={settle} text="Anchor" />;
		const tail = <text key="tail" text="Tail" />;
		const rows = signal([old, anchor, tail]);
		const h = await mount(() => ({ main: rows }), { credits: 2, autoAck: false });
		// In response to the first frame Tern already trimmed these, but omp has not read its input yet.
		expect(
			h.doc().apply([
				["del", "main/old"],
				["del", "main/anchor"],
			]),
		).toEqual([]);
		h.tern.event({ ev: "gone", sf: "s:t", ids: ["main/old", "main/anchor"] });
		h.tern.ackAll();
		rows.set([<text key="a" text="A" />, <text key="b" text="B" />, anchor, tail]);
		h.backend.flush();
		h.settle();
		expect(h.doc().nodes.get("main")!.c).toEqual(["main/a", "main/b", "main/tail"]);
	});

	it("sends appended rows and the echo with them before the retention notices", async () => {
		const settled = <text key="settled" ref={settle} text="Settled" />;
		const rows = signal([settled]);
		const typed = signal("");
		const h = await mount(() => ({ main: rows, dock: <editor text={typed} /> }), { credits: 2, autoAck: false });
		const sent = h.frames();
		rows.set([settled, <text key="a" text="A" />, <text key="b" text="B" />]);
		typed.set("h");
		h.backend.flush();
		expect(h.frames()).toBe(sent + 1);
		expect(h.doc().nodes.get("main")!.c).toEqual(["main/settled", "main/a", "main/b"]);
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "h" } }]);
	});

	it("repairs an insertion refused after a credit reset without replaying trimmed rows", async () => {
		const anchor = <text key="anchor" ref={settle} text="Trimmed" />;
		const tail = <text key="tail" text="Tail" />;
		const rows = signal([anchor, tail]);
		const h = await mount(() => ({ main: rows }), { credits: 1, autoAck: false });
		expect(h.doc().apply([["del", "main/anchor"]])).toEqual([]);
		rows.set([<text key="new" text="New" />, anchor, tail]);
		h.clock.advance(STALLED_ACK_MS);
		const s = h.tern.frames.at(-1)!.s;
		expect(h.tern.errors.splice(0)).toEqual([expect.stringContaining("main/anchor is not a child of main")]);
		const error = { ev: "error", sf: "s:t", s, op: 0, msg: "main/anchor is not a child of main" } as const;
		h.fire({ ev: "gone", sf: "s:t", ids: ["main/anchor"] }, error, { ev: "ack", sf: "s:t", s });
		expect(h.doc().nodes.get("main")!.c).toEqual(["main/new", "main/tail"]);
		const sent = h.frames();
		h.tern.ackAll();
		h.fire(error);
		h.clock.advance(RESYNC_INTERVAL_MS);
		expect(h.frames()).toBe(sent);
	});

	it("hoists overlays from main/dock into layer and sends focus from the surface focus", async () => {
		const open = signal(false);
		let field!: UiNode;
		const h = await mount(() => ({
			main: <text>transcript</text>,
			dock: (
				<col>
					<editor text="" />
					<Show when={open}>
						{() => (
							<overlay key="sheet" modal={true}>
								<input ref={n => (field = n)} text="linear" />
							</overlay>
						)}
					</Show>
				</col>
			),
			layer: <toast text="saved" />,
		}));
		open.set(true);
		h.surface.focus(field);
		h.settle();
		expect(h.ops()).toEqual([
			[
				"add",
				"dock/0/^sheet",
				"layer",
				"layer/0",
				{
					id: "dock/0/^sheet",
					k: "overlay",
					p: { modal: true },
					c: [{ id: "dock/0/^sheet/0", k: "input", p: { text: "linear" } }],
				},
			],
			["focus", "dock/0/^sheet/0"],
		]);
		expect(h.doc().shape("dock")).toEqual([{ k: "col", c: [{ k: "editor", p: { text: "" } }] }]);
		expect(h.run(() => open.set(false))).toEqual([
			["focus", null],
			["del", "dock/0/^sheet"],
		]);
	});

	it("sends a canvas as rows painted at the surface width, repainting on resize", async () => {
		const h = await mount(() => ({ main: <canvas paint={width => ["=".repeat(width)]} onMouse={() => true} /> }), {
			cols: 6,
		});
		expect(h.doc().tree("main/0")).toEqual({ id: "main/0", k: "rows", p: { cols: 6, lines: ["======"] } });
		h.fire({ ev: "resize", cols: 3 });
		expect(h.ops()).toEqual([["set", "main/0", { cols: 3, lines: ["==="] }]]);
	});

	it("reveals and scrolls from node fields", async () => {
		const reveal = signal<Reveal>({ at: "start", n: 1 });
		const scroll = signal<ScrollRequest>({ by: "page-up", n: 1 });
		const h = await mount(() => ({
			main: [<md reveal="end" text="a" />, <ansi reveal={reveal} scroll={scroll} text="log" />],
		}));
		expect(h.doc().reveals).toEqual([["main/0", "end"]]);
		const ops = h.run(() => {
			reveal.set({ at: "start", n: 2 });
			scroll.set({ by: "page-up", n: 3 });
		});
		expect(ops).toEqual([
			["reveal", "main/1", "start"],
			["scroll", "main/1", "page-up"],
			["scroll", "main/1", "page-up"],
		]);
		// `features` replaces, rather than extends, the negotiated list.
		h.fire({ ev: "features", features: ["adopt"] });
		expect(h.run(() => scroll.set({ by: "page-down", n: 4 }))).toEqual([]);
		h.fire({ ev: "features", features: ["scroll"] });
		expect(h.run(() => scroll.set({ by: "page-down", n: 5 }))).toEqual([["scroll", "main/1", "page-down"]]);
	});

	it("reveals a rebuilt node again only when its request moves", async () => {
		const rev = signal(0);
		const open = signal(false);
		const n = signal(1);
		const h = await mount(() => ({
			main: () => {
				rev();
				return open() ? (
					<col key="q" reveal={{ at: "start", n: n() }}>
						<text text={`open ${rev()}`} />
					</col>
				) : (
					<col key="q">
						<text text="folded" />
					</col>
				);
			},
		}));
		const reveals = (change: () => void) => h.run(change).filter(op => op[0] === "reveal");
		// The folded node opening (its record taken over) is a request it never had.
		expect(reveals(() => open.set(true))).toEqual([["reveal", "main/q", "start"]]);
		// Rebuilt with the same request (a key moving the highlight): no reveal.
		expect(reveals(() => rev.set(1))).toEqual([]);
		expect(reveals(() => n.set(2))).toEqual([["reveal", "main/q", "start"]]);
	});

	it("scrolls a rebuilt node on a new request, never on the one its predecessor had", async () => {
		const state = signal<{ text: string; scroll: ScrollRequest }>({ text: "a", scroll: { by: "end", n: 1 } });
		const h = await mount(() => ({ main: () => <ansi key="log" scroll={state().scroll} text={state().text} /> }));
		const scrolls = (next: { text: string; scroll: ScrollRequest }) =>
			h.run(() => state.set(next)).filter(op => op[0] === "scroll");
		expect(scrolls({ text: "b", scroll: { by: "end", n: 1 } })).toEqual([]);
		expect(scrolls({ text: "c", scroll: { by: "page-down", n: 2 } })).toEqual([["scroll", "main/log", "page-down"]]);
	});

	it("scrolls on the first request an existing node gets, never on the one it was added with", async () => {
		const scroll = signal<ScrollRequest | undefined>(undefined);
		const shown = signal(false);
		const h = await mount(() => ({
			main: [
				<ansi scroll={scroll} text="log" />,
				() => (shown() ? <ansi key="late" scroll={scroll} text="late" /> : null),
			],
		}));
		expect(h.run(() => scroll.set({ by: "start", n: 1 }))).toEqual([["scroll", "main/0", "start"]]);
		expect(h.run(() => shown.set(true)).filter(op => op[0] === "scroll")).toEqual([]);
		expect(h.run(() => scroll.set({ by: "line-down", n: 2 }))).toEqual([
			["scroll", "main/0", "line-down"],
			["scroll", "main/late", "line-down"],
		]);
	});

	it("sends `propKey` as the wire prop `key` and never the terminal-only `term` prop", async () => {
		const call = signal("call1");
		const look = signal({ border: "round" });
		const term = { term: look } as {};
		const h = await mount(() => ({ main: <tool key="t" propKey={call} name="read" {...term} /> }));
		expect(h.doc().tree("main/t").p).toEqual({ key: "call1", name: "read" });
		expect(h.run(() => look.set({ border: "sharp" }))).toEqual([]);
		expect(h.run(() => call.set("call2"))).toEqual([["set", "main/t", { key: "call2" }]]);
	});

	it("sends each icon glyph as its own `icon` span, without the space that padded it", async () => {
		const label = signal("\uf111 Active");
		const h = await mount(() => ({
			main: (
				<col key="c">
					<text key="styled" spans={[{ t: "Model \ue26d opus \uf00c", s: "accent" }, { t: " done" }]} />
					<list key="list">
						<item key="a" label={[{ t: "\uf07b src", s: "muted" }]} detail="no glyph here" value={"\uf00c"} />
					</list>
					<kv key="facts" items={[{ k: "\uf017 Time", v: [{ t: "now" }] }]} />
					<section key="fold" head={"\uf0e2 Rewind"} />
					<text key="state" text={label} />
				</col>
			),
		}));
		const shape = h.doc().tree("main/c").c!;
		expect(shape.map(node => node.p)).toEqual([
			{
				spans: [
					{ t: "Model", s: "accent" },
					{ t: "\ue26d", s: "accent icon" },
					{ t: "opus", s: "accent" },
					{ t: "\uf00c", s: "accent icon" },
					{ t: "done" },
				],
			},
			undefined,
			{ items: [{ k: [{ t: "\uf017", s: "icon" }, { t: "Time" }], v: [{ t: "now" }] }] },
			{ head: [{ t: "\uf0e2", s: "icon" }, { t: "Rewind" }] },
			{ spans: [{ t: "\uf111", s: "icon" }, { t: "Active" }] },
		]);
		expect(shape[1]!.c![0]!.p).toEqual({
			label: [
				{ t: "\uf07b", s: "muted icon" },
				{ t: "src", s: "muted" },
			],
			detail: "no glyph here",
			value: [{ t: "\uf00c", s: "icon" }],
		});
		// A plain label turns into spans while it holds an icon, and back when it no longer does.
		const sent = () => h.doc().tree("main/c/state").p;
		h.run(() => label.set("Idle"));
		expect(sent()).toEqual({ text: "Idle" });
		h.run(() => label.set("\uf111 Busy"));
		expect(sent()).toEqual({ text: "", spans: [{ t: "\uf111", s: "icon" }, { t: "Busy" }] });
	});

	it("anchors hoisted overlays and pickers to their own field, following its replacement wire id", async () => {
		const multiline = signal(true);
		const query = signal<[number, number]>([1, 1]);
		const h = await mount(() => ({
			dock: [
				<col key="left">
					<row key="line">
						<editor key="input" />
					</row>
					<picker key="popup" anchor={() => ({ caret: "line/input", query: query() })} />
				</col>,
				<col key="right">
					<row key="line">{() => (multiline() ? <editor key="input" /> : <input key="input" />)}</row>
					<overlay key="popup" anchor={{ caret: "line/input" }} />
				</col>,
			],
		}));
		const doc = h.doc();
		const fieldId = (owner: string) => doc.tree(`dock/${owner}/line`).c![0]!.id;
		const [left, right] = [fieldId("left"), fieldId("right")];
		const anchors = () => doc.tree("layer").c!.map(popup => popup.p);
		expect(anchors()).toEqual([{ anchor: { caret: left, query: [1, 1] } }, { anchor: { caret: right } }]);
		// A picker's query range goes out as is; only the keypath resolves to a wire id.
		h.run(() => query.set([1, 3]));
		expect(anchors()[0]).toEqual({ anchor: { caret: left, query: [1, 3] } });

		h.run(() => multiline.set(false));
		const replacement = fieldId("right");
		expect(replacement).not.toBe(right);
		expect(doc.tree(replacement).k).toBe("input");
		expect(anchors()).toEqual([{ anchor: { caret: left, query: [1, 3] } }, { anchor: { caret: replacement } }]);
	});

	it("anchors to a node moved into the referenced path, not the id its new path would generate", async () => {
		const active = signal(false);
		const field = <input key="field" />;
		const h = await mount(() => ({
			layer: (
				<col>
					<overlay key="popup" anchor={{ node: "active/field", side: "above" }} />
					<row key="idle">{() => (active() ? null : field)}</row>
					<row key="active">{() => (active() ? field : null)}</row>
				</col>
			),
		}));
		const doc = h.doc();
		const id = doc.tree("layer/0/idle").c![0]!.id;
		h.run(() => active.set(true));
		expect(doc.tree("layer/0/active").c![0]!.id).toBe(id);
		expect(doc.tree("layer/0/popup").p).toEqual({ anchor: { node: id, side: "above" } });
		h.run(() => active.set(false));
		expect(doc.tree("layer/0/popup").p).toBeUndefined();
	});

	it("sends an overlay's child keyed `end` as its `end` id, following one added or removed later", async () => {
		const pen = signal(false);
		const h = await mount(() => ({
			layer: (
				<overlay key="popup" head="Preview">
					{() => (pen() ? <button key="end" icon="pen" aria="Edit" /> : null)}
					<text key="body" text="body" />
				</overlay>
			),
		}));
		const doc = h.doc();
		const popup = () => doc.tree("layer").c![0]!;
		expect(popup().p).toEqual({ head: "Preview" });
		// Only the children changed, not the overlay's props: the `end` id still goes out.
		h.run(() => pen.set(true));
		const end = popup().c!.find(child => child.k === "button")?.id;
		expect(end).toBeDefined();
		expect(popup().p).toEqual({ head: "Preview", end });
		h.run(() => pen.set(false));
		expect(popup().p).toEqual({ head: "Preview" });
	});

	it("anchors a layer overlay to a node in another region by the node itself, once that node is placed", async () => {
		const shown = signal(false);
		const chip = (<card key="chip" />) as UiNode;
		const h = await mount(() => ({
			dock: <row key="chips">{() => (shown() ? chip : null)}</row>,
			layer: <overlay key="preview" anchor={{ node: chip, side: "above" }} />,
		}));
		const doc = h.doc();
		const popup = () => doc.tree("layer").c![0]!;
		// Not drawn yet: no anchor goes out (nor the node object).
		expect(popup().p).toBeUndefined();
		h.run(() => shown.set(true));
		const id = doc.tree("dock/chips").c![0]!.id;
		expect(popup().p).toEqual({ anchor: { node: id, side: "above" } });
	});

	it("translates a list's selected key and a section's `head` child to wire ids, following a replaced head", async () => {
		const selected = signal("b");
		const live = signal(true);
		const h = await mount(() => ({
			main: [
				<list selected={selected}>
					<item key="a" label="A" />
					<item key="b" label="B" />
				</list>,
				<section collapsible>
					{() => (live() ? <row key="head" /> : <text key="head" text="Thought" />)}
					<md key="body" text="body" />
				</section>,
			],
		}));
		expect(h.doc().tree("main/0").p).toEqual({ selected: "main/0/b" });
		expect(h.doc().tree("main/1").p).toEqual({ collapsible: true, head: "main/1/head" });
		expect(h.run(() => selected.set("a"))).toEqual([["set", "main/0", { selected: "main/0/a" }]]);
		h.run(() => live.set(false));
		const section = h.doc().tree("main/1");
		expect(section.p).toEqual({ collapsible: true, head: section.c?.[0]?.id });
	});

	it("keeps the terminal's document equal to a fresh description through random edits", async () => {
		let seed = 0x5eed;
		const random = () => {
			seed = (seed * 1_103_515_245 + 12_345) >>> 0;
			return seed / 2 ** 32;
		};
		const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
		interface Spec {
			k: "col" | "card" | "text" | "md" | "overlay";
			key?: string;
			tone?: string;
			text?: string;
			c?: Spec[];
		}
		const gen = (depth: number): Spec => {
			const k = depth > 0 && random() < 0.1 ? "overlay" : pick(["col", "card", "text", "md"] as const);
			const spec: Spec = { k };
			if (random() < 0.5) spec.key = pick(["a", "b", "c", "d"]);
			if (random() < 0.4) spec.tone = pick(["info", "error"]);
			if (k === "text" || k === "md") spec.text = pick(["x", "xy", "xyz", "q"]);
			else if (depth < 3) spec.c = Array.from({ length: Math.floor(random() * 4) }, () => gen(depth + 1));
			return spec;
		};
		// Specs render as nodes cached on the spec, so unchanged specs keep their nodes.
		const kNode = Symbol("node");
		type Cached = Spec & { [kNode]?: JSXNode };
		const mutate = (spec: Spec): Spec => {
			const roll = random();
			if (roll < 0.2) return gen(1);
			const out: Cached = { ...spec };
			delete out[kNode];
			if (roll < 0.4) out.tone = random() < 0.5 ? undefined : pick(["info", "error", "success"]);
			if (out.text !== undefined && roll < 0.6) out.text = random() < 0.7 ? `${out.text}${pick(["!", "é"])}` : "new";
			if (out.c) {
				let c = out.c.map(child => (random() < 0.5 ? mutate(child) : child));
				if (random() < 0.3) c = c.sort(() => random() - 0.5);
				if (random() < 0.2) c.splice(Math.floor(random() * (c.length + 1)), 0, gen(2));
				if (random() < 0.2 && c.length > 0) c.splice(Math.floor(random() * c.length), 1);
				out.c = c;
			}
			return out;
		};
		/** Renders `spec`; `cached` reuses and stores nodes on the specs, otherwise every node is fresh. */
		const render = (spec: Cached, cached: boolean): JSXNode => {
			if (cached && spec[kNode]) return spec[kNode];
			const seen = new Set<string>();
			const kids = (spec.c ?? []).map(child => {
				// Keys stay unique among siblings.
				if (child.key !== undefined && seen.has(child.key)) child = { ...child, key: undefined };
				if (child.key !== undefined) seen.add(child.key);
				return render(child, cached);
			});
			const Kind = spec.k;
			const node =
				Kind === "text" || Kind === "md" ? (
					<Kind key={spec.key} tone={spec.tone as never} text={spec.text} />
				) : (
					<Kind key={spec.key} tone={spec.tone as never}>
						{kids}
					</Kind>
				);
			if (cached) spec[kNode] = node;
			return node;
		};
		let main: Spec[] = [gen(0), gen(0)];
		let dock: Spec[] = [gen(0)];
		const state = signal({ main, dock });
		const h = await mount(() => ({
			main: () => state().main.map(spec => render(spec, true)),
			dock: () => state().dock.map(spec => render(spec, true)),
		}));
		for (let step = 0; step < 150; step++) {
			main = main.map(spec => (random() < 0.4 ? mutate(spec) : spec));
			if (random() < 0.2) main = [...main, gen(0)];
			if (random() < 0.1 && main.length > 1) main = main.slice(1);
			dock = dock.map(spec => (random() < 0.3 ? mutate(spec) : spec));
			const snapshot = { main, dock };
			h.run(() => state.set(snapshot));
			// The same specs are rendered fresh for the reference (no shared nodes).
			const reference = await mount(() => ({
				main: snapshot.main.map(spec => render(spec, false)),
				dock: snapshot.dock.map(spec => render(spec, false)),
			}));
			expect(regions(h)).toEqual(regions(reference));
		}
	});
});

describe("native pacing and transport", () => {
	it("keeps at most `credits` frames unacknowledged and coalesces changes made while blocked", async () => {
		const text = signal("");
		const h = await mount(() => ({ main: <md stream={true}>{text}</md> }), { credits: 2, autoAck: false });
		h.tern.ackAll();
		h.settle();
		const sent = h.frames();
		for (const token of ["one", " two", " three", " four"]) h.run(() => text.set(text() + token));
		expect(h.frames()).toBe(sent + 2);
		h.ops();
		h.tern.ackAll();
		expect(h.run(() => {})).toEqual([["text", "main/0", "append", " three four"]]);
		expect(h.doc().tree("main/0").p).toEqual({ stream: true, text: "one two three four" });
	});

	it("resets the credits when the oldest frame stays unacknowledged", async () => {
		const text = signal("a");
		const h = await mount(() => ({ main: <text>{text}</text> }), { credits: 1, autoAck: false });
		const sent = h.frames();
		h.run(() => text.set("ab"));
		h.clock.advance(4999);
		expect(h.frames()).toBe(sent);
		h.clock.advance(1);
		expect(h.frames()).toBe(sent + 1);
		expect(h.doc().tree("main/0").p).toEqual({ text: "ab" });
	});

	it("lets a keystroke echo overdraw stalled credits while transcript changes still wait", async () => {
		const transcript = signal("");
		const { h } = await stalled(<text>{transcript}</text>);
		// A streaming transcript spends the only credit, and Tern stops acknowledging.
		h.run(() => transcript.set("one"));
		const sent = h.frames();
		h.run(() => transcript.set("one two"));
		expect(h.frames()).toBe(sent);
		// The echo goes out at once, carrying the held transcript change with it.
		h.press("h", "h");
		expect(h.frames()).toBe(sent + 1);
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "h" } }]);
		expect(h.doc().tree("main/0").p).toEqual({ text: "one two" });
		// A transcript change alone still waits for an ack.
		h.run(() => transcript.set("one two three"));
		expect(h.frames()).toBe(sent + 1);
		// Echoes run two frames past the credit, then wait until the oldest stops counting (250 ms), not 5 s.
		h.press("i", "i");
		expect(h.frames()).toBe(sent + 2);
		h.press("!", "!");
		expect(h.frames()).toBe(sent + 2);
		h.clock.advance(249);
		expect(h.frames()).toBe(sent + 2);
		h.clock.advance(1);
		expect(h.frames()).toBe(sent + 3);
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "hi!" } }]);
	});

	it("lends no overdraft to a transcript change after input that changed nothing, but does to a Tern edit", async () => {
		const transcript = signal("");
		const { h, field } = await stalled(<text>{transcript}</text>);
		const edit = (text: string, cursor: number) =>
			h.fire({ ev: "edit", sf: "s:t", id: h.backend.idOf(field)!, from: 0, to: 0, text, cursor, len: 0 });
		// A streaming transcript spends the only credit, and Tern stops acknowledging.
		h.run(() => transcript.set("one"));
		const sent = h.frames();
		// Left at the start of an empty editor, and a Tern caret move to where the caret is, change nothing.
		h.press("left", undefined, "\x1b[D");
		edit("", 0);
		h.run(() => transcript.set("one two"));
		expect(h.frames()).toBe(sent);
		// Nor does a no-op key typed while that transcript change is held.
		h.press("left", undefined, "\x1b[D");
		h.run(() => transcript.set("one two three"));
		expect(h.frames()).toBe(sent);
		// A Tern edit that changes the editor echoes at once, carrying the held transcript with it.
		edit("h", 1);
		expect(h.frames()).toBe(sent + 1);
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "h" } }]);
		expect(h.doc().tree("main/0").p).toEqual({ text: "one two three" });
	});

	it("lets the echo of a click overdraw stalled credits, so a form it closes leaves Tern at once", async () => {
		const open = signal(true);
		const h = await mount(
			() => ({
				main: [
					<text>streaming</text>,
					<Show when={open}>
						<col key="form">
							<button key="submit" text="Submit" onAction={() => open.set(false)} />
						</col>
					</Show>,
				],
			}),
			{ credits: 1, autoAck: false },
		);
		// The first frame holds the only credit and is never acknowledged.
		expect(h.doc().nodes.has("main/form/submit")).toBe(true);
		h.fire({ ev: "action", sf: "s:t", id: "main/form/submit", act: "click" });
		// Held behind the credit, the form would stay on screen: further clicks would name a node already let go of.
		expect(h.doc().nodes.has("main/form")).toBe(false);
	});

	it("sends an md the link schemes routed here and hands a click on one back as the href's select", async () => {
		try {
			const picked: string[] = [];
			const acts: string[] = [];
			const h = await mount(() => ({
				main: (
					<col key="reply" onSelect={href => picked.push(href)} onAction={act => acts.push(act)}>
						<md key="text" text="[grow this](cc-stretch:open/1/0/2)" />
						<md key="thought" text="[aside](cc-stretch:open/1/0/3)" links={[]} />
						<md key="narrow" text="[aside](cc-stretch:open/1/0/4)" links={["cc-stretch", "unrouted"]} />
						<button key="b" text="Link" />
					</col>
				),
			}));
			expect(h.doc().nodes.get("main/reply/text")?.p.links).toBeUndefined();
			// Schemes routed after the reply is on screen reach it, and leave it once no longer routed.
			h.run(() => setLinkSchemes(["cc-stretch"]));
			expect(h.doc().nodes.get("main/reply/text")?.p.links).toEqual(["cc-stretch"]);
			expect(h.doc().nodes.get("main/reply/thought")?.p.links).toEqual([]);
			// A node's own `links` narrow the routed set: a scheme nobody routes is never claimed.
			expect(h.doc().nodes.get("main/reply/narrow")?.p.links).toEqual(["cc-stretch"]);
			h.fire({ ev: "action", sf: "s:t", id: "main/reply/text", act: "link", value: "cc-stretch:open/1/0/2" });
			expect(picked).toEqual(["cc-stretch:open/1/0/2"]);
			// Another node's own `link` action stays an action.
			h.fire({ ev: "action", sf: "s:t", id: "main/reply/b", act: "link", value: "x" });
			expect(acts).toEqual(["link"]);
			h.run(() => setLinkSchemes([]));
			expect(h.doc().nodes.get("main/reply/text")?.p.links).toBeUndefined();
			// Nothing routed: a node's own `links` are not sent either.
			expect(h.doc().nodes.get("main/reply/thought")?.p.links).toBeUndefined();
		} finally {
			setLinkSchemes([]);
		}
	});

	it("echoes a key typed while a split redraw is in flight once the split is out", async () => {
		const replace = signal(false);
		const block = "界".repeat(72 * 1024);
		const big = ["a", "b", "c"].map(key => <text key={key}>{block}</text>);
		const { h } = await stalled(() => (replace() ? big : []));
		const sent = h.frames();
		// A redraw over the frame limit goes out in two frames; the second waits for the first's ack.
		h.run(() => replace.set(true));
		expect(h.frames()).toBe(sent + 1);
		// A key typed meanwhile waits behind the split.
		h.press("h", "h");
		expect(h.frames()).toBe(sent + 1);
		// The ack releases the rest of the split, and the echo follows it without waiting for another ack.
		h.tern.ackAll();
		h.settle();
		expect(h.frames()).toBe(sent + 3);
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "h" } }]);
	});

	it("holds an ordinary update behind stalled output even when the outstanding ack times out", async () => {
		const text = signal("before");
		const h = await mount(() => ({ main: <text>{text}</text> }), { credits: 1, autoAck: false });
		h.tern.ackAll();
		h.run(() => text.set("unacknowledged"));
		const sent = h.frames();
		h.run(() => text.set("held"));
		expect(h.frames()).toBe(sent);
		const resumes: (() => void)[] = [];
		h.connection.driver.deferOutput = resume => {
			resumes.push(resume);
			return true;
		};
		h.clock.advance(STALLED_ACK_MS);
		h.run(() => text.set("latest"));
		expect(h.frames()).toBe(sent);
		expect(resumes).toHaveLength(1);
		delete h.connection.driver.deferOutput;
		resumes[0]!();
		h.settle();
		expect(h.frames()).toBe(sent + 1);
		expect(h.doc().tree("main/0").p).toEqual({ text: "latest" });
	});

	it("coalesces lost chunks and new transcript updates behind a slow output queue", async () => {
		const text = signal("before");
		const h = await mount(() => ({ main: <text>{text}</text> }), { credits: 1 });
		const sent = h.frames();
		const resumes: (() => void)[] = [];
		h.connection.driver.deferOutput = resume => {
			resumes.push(resume);
			return true;
		};
		const lost = { ev: "error", msg: "chunked f message dropped: timed out" } as const;
		h.fire(lost);
		h.run(() => text.set("during"));
		h.clock.advance(6000);
		h.fire(lost);
		h.run(() => text.set("latest"));
		expect(h.frames()).toBe(sent);
		expect(resumes).toHaveLength(1);
		delete h.connection.driver.deferOutput;
		resumes[0]!();
		h.settle();
		h.clock.advance(RESYNC_INTERVAL_MS);
		h.settle();
		expect(h.frames()).toBe(sent + 1);
		expect(h.doc().shape("main")).toEqual([{ k: "text", p: { text: "latest" } }]);
	});

	it("opens a held surface at once but sends its document only once released, whole", async () => {
		const text = signal("welcome");
		const h = await mount(() => ({ main: <text>{text}</text> }), {}, { held: true });
		h.run(() => text.set("resumed transcript"));
		expect(h.tern.sent("o")).toEqual([{ id: "s:t", mode: "inline" }]);
		expect(h.frames()).toBe(0);
		h.backend.release();
		h.settle();
		expect(h.frames()).toBe(1);
		expect(h.doc().shape("main")).toEqual([{ k: "text", p: { text: "resumed transcript" } }]);
	});

	it("describes the surface again in place when the terminal loses a frame, at most once an interval", async () => {
		const text = signal("streamed");
		const h = await mount(() => ({ main: <text>{text}</text> }));
		const doc = h.doc();
		// The lost frame carried an append: without a resync every later append lands on the wrong text.
		h.tern.lose = 1;
		h.run(() => text.set("streamed, then lost"));
		h.run(() => text.set("streamed, then lost, then more"));
		expect(h.doc()).toBe(doc);
		expect(h.tern.received.filter(message => message.verb === "o")).toHaveLength(1);
		expect(doc.shape("main")).toEqual([{ k: "text", p: { text: "streamed, then lost, then more" } }]);

		h.tern.lose = 1;
		h.run(() => text.set("again"));
		expect(doc.shape("main")).toEqual([{ k: "text", p: { text: "streamed, then lost, then more" } }]);
		h.clock.advance(RESYNC_INTERVAL_MS);
		h.settle();
		expect(doc.shape("main")).toEqual([{ k: "text", p: { text: "again" } }]);
	});

	it("reopens a lost surface and redraws it, ignoring late errors for frames from the old surface", async () => {
		const text = signal("before");
		const h = await mount(() => ({ main: <text>{text}</text> }));
		h.tern.docs.delete("s:t");
		h.run(() => text.set("after"));
		const error = { ev: "error", sf: "s:t", s: h.tern.frames.at(-1)!.s, msg: "unknown surface s:t" } as const;
		h.fire(error);
		const recovered = h.doc();
		expect(recovered.shape("main")).toEqual([{ k: "text", p: { text: "after" } }]);
		h.tern.event(error);
		h.run(() => text.set("later"));
		expect(recovered.shape("main")).toEqual([{ k: "text", p: { text: "later" } }]);
		// Only frames sent to the lost surface were refused.
		expect(new Set(h.tern.errors.splice(0))).toEqual(new Set(["frame for unopened surface s:t"]));
	});

	it("stops sending after a rejected reopen, even across credit resets, until a new surface is requested", async () => {
		const text = signal("before");
		const h = await mount(() => ({ main: <text>{text}</text> }), { credits: 1, autoAck: false });
		h.tern.ackAll();
		h.settle();
		h.tern.docs.delete("s:t");
		h.run(() => text.set("lost"));
		const rejected = h.tern.frames.at(-1)!.s;
		h.fire({ ev: "error", sf: "s:t", s: rejected, msg: "unknown surface s:t" });
		const retry = h.tern.frames.at(-1)!.s;
		expect(retry).toBeGreaterThan(rejected);

		h.tern.docs.delete("s:t");
		h.fire({ ev: "ack", sf: "s:t", s: rejected }, { ev: "error", sf: "s:t", s: retry, msg: "unknown surface s:t" });
		for (const value of ["while blocked", "latest"]) {
			text.set(value);
			h.clock.advance(5000);
			h.settle();
		}
		expect(h.tern.frames.at(-1)!.s).toBe(retry);
		expect(h.tern.docs.has("s:t")).toBe(false);
		h.fire({ ev: "gone", ids: ["s:t"] });
		expect(h.doc().shape("main")).toEqual([{ k: "text", p: { text: "latest" } }]);
		expect(new Set(h.tern.errors.splice(0))).toEqual(new Set(["frame for unopened surface s:t"]));
	});

	it("redraws a large replacement transcript in UTF-8-bounded frames", async () => {
		const replace = signal(false);
		const block = "界".repeat(72 * 1024);
		const old = (
			<card key="old" ref={settle}>
				<text>Old chat</text>
			</card>
		);
		const removed = (
			<text key="removed" ref={settle}>
				Removed from the new view
			</text>
		);
		const [a, b, c] = ["a", "b", "c"].map(key => <text key={key}>{block}</text>);
		const h = await mount(() => ({ main: () => (replace() ? [a, old, b, c] : [removed, old]) }), {
			credits: 3,
			autoAck: false,
		});
		const start = h.tern.received.length;
		const frameSizes = () =>
			h.tern.received
				.slice(start)
				.filter(m => m.verb === "f")
				.map(m => Buffer.byteLength(m.body));
		h.tern.ackAll();
		h.run(() => replace.set(true));
		expect(frameSizes()).toHaveLength(1);
		expect(Math.max(...frameSizes())).toBeLessThanOrEqual(512 * 1024);

		// Retention can remove both a queued insertion anchor and a row about to be deleted.
		const doc = h.doc();
		expect(
			doc.apply([
				["del", "main/old"],
				["del", "main/removed"],
			]),
		).toEqual([]);
		h.tern.event({ ev: "gone", sf: "s:t", ids: ["main/old", "main/removed"] });
		h.tern.ackAll();
		h.settle();
		expect(frameSizes()).toHaveLength(2);
		expect(Math.max(...frameSizes())).toBeLessThanOrEqual(512 * 1024);
		expect(doc.tree("main").c?.map(node => node.id)).toEqual(["main/a", "main/b", "main/c"]);
	});

	it("chunks frames over the negotiated APC limit", async () => {
		const long = "é漢🙂 ".repeat(40);
		const h = await mount(() => ({ main: <text>{long}</text> }), { apc: 32 });
		expect(h.tern.received.find(m => m.verb === "f")!.chunks).toBeGreaterThan(5);
		for (const payload of h.tern.apc.filter(p => p.startsWith("tsp;f;")))
			expect(Buffer.byteLength(parseTspApc(`\x1b_${payload}`)!.body)).toBeLessThanOrEqual(32);
		expect(h.doc().tree("main/0").p).toEqual({ text: long });
	});

	it("adopts its surface after stop/start, redrawing the dropped live regions, and reopens fresh when lost", async () => {
		const h = await mount(() => ({ main: <text>kept</text>, dock: <text>composer</text> }));
		h.backend.stop();
		h.backend.start(h.connection);
		h.settle();
		expect(h.tern.sent("o").at(-1)).toEqual({ id: "s:t", mode: "inline", adopt: true });
		expect(h.tern.sent("x")).toEqual([{ id: "s:t", keep: true }]);
		// The keep-close dropped the live regions: only they come back; `main` stayed in the terminal.
		expect(h.ops().map(op => op.slice(0, 3))).toEqual([
			["add", "dock", "s:t"],
			["add", "layer", "s:t"],
			["add", "dock/0", "dock"],
		]);
		expect(h.doc().shape("main")).toEqual([{ k: "text", p: { text: "kept" } }]);
		expect(h.doc().shape("dock")).toEqual([{ k: "text", p: { text: "composer" } }]);
		h.backend.stop();
		h.tern.docs.delete("s:t");
		h.backend.start(h.connection);
		h.settle();
		expect(h.tern.sent("o").slice(-2)).toEqual([
			{ id: "s:t", mode: "inline", adopt: true },
			{ id: "s:t", mode: "inline" },
		]);
		expect(h.doc().shape("main")).toEqual([{ k: "text", p: { text: "kept" } }]);
		// Only the live regions' frame, sent before the terminal said it lost the surface, was refused.
		expect(h.tern.errors.splice(0)).toEqual(["frame for unopened surface s:t"]);
	});
});

describe("native blobs", () => {
	const image = () => {
		const bytes = crypto.getRandomValues(new Uint8Array(64));
		return { bytes, id: registerBlob(bytes, "image/png") };
	};

	it("asks about first-frame blobs and uploads the ones the terminal lacks", async () => {
		const pic = image();
		const h = await mount(() => ({ main: <image blob={pic.id} alt="pic" /> }));
		expect(h.tern.sent("q").slice(1)).toEqual([{ q: "blobs", ids: [pic.id] }]);
		expect(h.tern.received.filter(m => m.verb === "b").map(m => m.params)).toEqual([
			{ id: pic.id, mime: "image/png" },
		]);
		expect(h.tern.blobs.get(pic.id)).toEqual(pic.bytes);
		expect(pic.id).toBe(sha256(pic.bytes));
	});

	it("does not upload a blob the terminal holds, and re-uploads it when the terminal reports it gone", async () => {
		const pic = image();
		const h = await mount(() => ({ main: <image blob={pic.id} /> }), { heldBlobs: [pic.bytes] });
		expect(h.tern.sent("b")).toEqual([]);
		h.tern.blobs.delete(pic.id);
		h.fire({ ev: "gone", ids: [pic.id] });
		expect(h.tern.sent("b")).toHaveLength(1);
		expect(h.tern.blobs.get(pic.id)).toEqual(pic.bytes);
	});

	it("uploads later blobs inline ahead of their frame, and blobs of terminals without the feature", async () => {
		const [first, later] = [image(), image()];
		const shown = signal(false);
		const h = await mount(() => ({
			main: [<image blob={first.id} />, () => (shown() ? <image blob={later.id} /> : null)],
		}));
		h.run(() => shown.set(true));
		expect(h.tern.received.map(m => m.verb).slice(-2)).toEqual(["b", "f"]);
		expect(h.tern.sent("q")).toHaveLength(2);

		const bare = image();
		const plain = await mount(() => ({ main: <image blob={bare.id} /> }), { features: [] });
		expect(plain.tern.sent("q")).toHaveLength(1);
		expect(plain.tern.sent("b")).toHaveLength(1);
	});

	it("asks about the blobs of a transcript built after the surface opened", async () => {
		const pic = image();
		const resumed = signal(false);
		const h = await mount(() => ({ main: () => (resumed() ? <image blob={pic.id} /> : null) }), {
			heldBlobs: [pic.bytes],
		});
		h.run(() => resumed.set(true));
		expect(h.tern.sent("q").slice(1)).toEqual([{ q: "blobs", ids: [pic.id] }]);
		expect(h.tern.sent("b")).toEqual([]);
		expect(h.doc().shape("main")).toEqual([{ k: "image", p: { blob: pic.id } }]);
	});

	it("uploads anyway when the blobs query goes unanswered", async () => {
		const pic = image();
		const h = await mount(() => ({ main: <image blob={pic.id} /> }), { answerBlobs: false });
		h.clock.advance(BLOB_REPLY_MS - 1);
		expect(h.tern.sent("b")).toEqual([]);
		h.clock.advance(1);
		expect(h.tern.sent("b")).toHaveLength(1);
	});
});

describe("native stylesheets", () => {
	it("sends a registered sheet once ahead of the frame using it, again on change and on a reopened surface", async () => {
		installNativeStylesheet("test-graph", ".g{color:red}");
		const shown = signal(false);
		const h = await mount(() => ({ main: () => (shown() ? <el tag="div" class="g" /> : null) }), {
			features: ["blobs", "styles"],
		});
		const sheets = () =>
			(h.tern.sent("s") as { sf: string; name: string; css: string }[]).filter(sheet => sheet.name === "test-graph");
		expect(sheets()).toEqual([{ sf: "s:t", name: "test-graph", css: ".g{color:red}" }]);
		h.run(() => shown.set(true));
		expect(sheets()).toHaveLength(1);

		installNativeStylesheet("test-graph", ".g{color:blue}");
		h.run(() => shown.set(false));
		expect(h.tern.received.map(m => m.verb).slice(-2)).toEqual(["s", "f"]);
		expect(sheets().at(-1)).toEqual({ sf: "s:t", name: "test-graph", css: ".g{color:blue}" });

		// A surface the terminal dropped opens fresh, without the sheets it had.
		h.fire({ ev: "gone", ids: ["s:t"] });
		expect(sheets()).toHaveLength(3);
	});

	it("sends no sheet to a terminal without the styles feature", async () => {
		installNativeStylesheet("test-plain", ".p{}");
		const h = await mount(() => ({ main: <text text="x" /> }), { features: ["blobs"] });
		expect(h.tern.sent("s")).toEqual([]);
	});
});

describe("native events", () => {
	it("routes UI events to the named node, bubbling to the nearest handler with its keypath", async () => {
		const events: UiEvent[] = [];
		const toggled: boolean[] = [];
		const h = await mount(() => ({
			main: [
				<text>other</text>,
				<card
					key="tool"
					collapsible={true}
					onToggle={collapsed => toggled.push(collapsed)}
					onEvent={e => events.push(e)}
				>
					<list key="body">
						<item key="a" label="A" />
						<item key="b" label="B" />
					</list>
				</card>,
			],
		}));
		const sf = "s:t";
		h.fire(
			{ ev: "toggle", sf, id: "main/tool", collapsed: true },
			{ ev: "select", sf, id: "main/tool/body", item: "main/tool/body/a" },
			{ ev: "action", sf, id: "main/tool/body/b", act: "copy", mods: ["shift"] },
			{ ev: "toggle", sf: "other", id: "main/tool", collapsed: false },
		);
		expect(toggled).toEqual([true]);
		expect(events).toEqual([
			{ type: "select", key: "body", item: "a" },
			{ type: "action", key: "body/b", act: "copy", mods: ["shift"] },
		]);
	});

	it("keeps a controlled menu open and checked in sync with Tern's pointer events", async () => {
		const open = signal(false);
		const checked = signal(true);
		const h = await mount(() => ({
			dock: (
				<menu
					key="options"
					open={open}
					items={() => [{ id: "timestamps", checked: checked() }]}
					onToggle={collapsed => open.set(!collapsed)}
					onAction={(act, event) => {
						if (act === "timestamps" && event.checked !== undefined) checked.set(event.checked);
					}}
				/>
			),
		}));
		const route = { sf: "s:t", id: "dock/options" };
		h.fire({ ev: "toggle", ...route, open: true });
		expect(h.doc().tree(route.id).p).toMatchObject({ open: true });
		h.fire({ ev: "action", ...route, act: "timestamps", checked: false }, { ev: "toggle", ...route, open: false });
		expect(h.doc().tree(route.id).p).toMatchObject({ open: false, items: [{ id: "timestamps", checked: false }] });
	});

	it("uses the toggled tree row's key, not the tree node's keypath, to name the folded branch", async () => {
		const toggles: [boolean, string | undefined][] = [];
		const h = await mount(() => ({
			main: (
				<tree
					key="files"
					nodes={[{ id: "src", label: "src", children: [{ id: "src/a", label: "a" }] }]}
					onToggle={(collapsed, event) => toggles.push([collapsed, event.item])}
				/>
			),
		}));
		h.fire({ ev: "toggle", sf: "s:t", id: "main/files", key: "src", collapsed: true });
		expect(toggles).toEqual([[true, "src"]]);
	});

	it("updates pane visibility from the live surface, ignoring malformed and unknown events", async () => {
		const h = await mount(() => ({ main: <text>live</text> }));
		h.fire({ ev: "resize", sf: "s:t", cols: 60, visible: false, cell: { w: 8, h: 16 } });
		expect(h.connection.visible()).toBe(false);
		h.tern.input({ type: "tsp", verb: "e", params: {}, body: '{"ev":"constructor"}' });
		h.tern.input({ type: "tsp", verb: "e", params: {}, body: '{"ev":"resize","cols":20,"cell":{"w":"x","h":5}}' });
		h.fire({ ev: "visible", sf: "s:t", visible: true });
		expect([h.connection.cols(), h.connection.cell(), h.connection.visible()]).toEqual([60, { w: 8, h: 16 }, true]);
	});

	it("accepts a send only for the addressed live field while it is sendable", async () => {
		const ready = signal(true);
		const prompts: string[] = [];
		const h = await mount(() => ({
			dock: (
				<col onSend={text => prompts.push(text)}>
					<input key="composer" sendable={ready} />
					<input key="filter" />
					<input key="locked" sendable readonly />
					<text key="hint">Type a prompt</text>
				</col>
			),
		}));
		const send = (key: string, text: string) => h.tern.event({ ev: "send", sf: "s:t", id: `dock/0/${key}`, text });
		send("composer", "first");
		send("filter", "wrong field");
		send("locked", "readonly");
		send("composer", "  \n");
		send("hint", "not a field");
		send("composer/stale", "unknown");
		h.settle();
		send("composer", "late");
		h.run(() => ready.set(false));
		expect(prompts).toEqual(["first"]);
	});

	it("delivers a key hold to the field's onHold with the key as its hold prop lists it", async () => {
		const holds: UiEvent[] = [];
		const h = await mount(() => ({
			dock: <input key="composer" hold={["ctrl+space"]} onHold={e => holds.push(e)} />,
		}));
		const route = { sf: "s:t", id: "dock/composer" };
		h.fire(
			{ ev: "hold", ...route, key: "ctrl+space", on: true },
			{ ev: "hold", ...route, key: "ctrl+space", on: false },
		);
		expect(holds).toEqual([
			{ type: "hold", key: "", held: "ctrl+space", on: true },
			{ type: "hold", key: "", held: "ctrl+space", on: false },
		]);
	});

	it("updates reactive text when the addressed control commits a numeric value without an item", async () => {
		const value = signal(0.5);
		const h = await mount(() => ({
			main: [
				<text key="bound" text={() => `Bound value: ${value()}`} />,
				<el
					key="control"
					onChange={event => {
						if (!("item" in event) && typeof event.value === "number") value.set(event.value);
					}}
				/>,
			],
		}));
		h.tern.input({
			type: "tsp",
			verb: "e",
			params: {},
			body: '{"ev":"change","sf":"s:t","id":"main/control","value":0.6}',
		});
		h.settle();
		expect(h.doc().tree("main/bound").p).toMatchObject({ text: "Bound value: 0.6" });
	});

	it("routes document editing, source and comment events to their distinct UI events", async () => {
		const events: UiEvent[] = [];
		const h = await mount(() => ({
			main: <doc key="plan" edit comment text="Alpha line" onEvent={e => events.push(e)} />,
		}));
		const route = { sf: "s:t", id: "main/plan" };
		h.fire(
			{ ev: "comment", ...route, quote: "Alpha", at: 0, note: "clarify" },
			{ ev: "editing", ...route, on: true },
			{ ev: "comment", ...route, comment: "c1", note: "name the API" },
			{ ev: "change", ...route, text: "# Plan\n" },
			{ ev: "uncomment", ...route, comment: "c1" },
		);
		expect(events).toEqual([
			{ type: "comment", key: "", quote: "Alpha", at: 0, note: "clarify" },
			{ type: "editing", key: "", on: true },
			{ type: "commentNote", key: "", comment: "c1", note: "name the API" },
			{ type: "docChange", key: "", text: "# Plan\n" },
			{ type: "uncomment", key: "", comment: "c1" },
		]);
	});

	it("decodes chunked edit events and delivers them to the editor", async () => {
		const edits: UiEvent[] = [];
		const h = await mount(() => ({ dock: <editor text="ab" onEdit={e => edits.push(e)} /> }));
		const body = JSON.stringify({
			ev: "edit",
			sf: "s:t",
			id: "dock/0",
			from: 2,
			to: 2,
			text: "c€",
			cursor: 4,
			len: 2,
		});
		h.tern.eventChunks([body.slice(0, 10), body.slice(10, 30), body.slice(30)]);
		h.settle();
		expect(edits).toEqual([{ type: "edit", key: "", from: 2, to: 2, text: "c€", cursor: 4, len: 2 }]);
	});

	it("edits a focused editor from raw keys and pastes, as Tern forwards them", async () => {
		// Tern leaves an omp editor's editing to the program: typed keys arrive raw, not as `edit` events.
		const text = signal("");
		let field!: UiNode;
		const h = await mount(() => ({ dock: selfEditing(text, n => (field = n)) }));
		h.surface.focus(field);
		for (const ch of "hi") h.tern.input({ type: "key", key: { id: ch, text: ch, kind: "press", raw: ch } });
		h.tern.input({ type: "paste", paste: { text: " there" } });
		h.settle();
		expect(text()).toBe("hi there");
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "hi there" } }]);
	});

	it("shows a raw selection on Tern and honors a subsequent native caret move to the same offset", async () => {
		const text = signal("ab\ncd");
		const cursor = signal(1);
		let field!: UiNode;
		const h = await mount(() => ({
			dock: (
				<editor
					ref={n => (field = n)}
					text={text}
					cursor={cursor}
					onEdit={e => {
						text.set(text().slice(0, e.from) + e.text + text().slice(e.to));
						cursor.set(e.cursor);
					}}
				/>
			),
		}));
		h.surface.focus(field);
		h.press("super+a", undefined, "\x1b[97;9u");
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "ab\ncd", cursor: 5, anchor: 0 } }]);
		h.fire({ ev: "edit", sf: "s:t", id: "dock/0", from: 5, to: 5, text: "", cursor: 5, len: 5 });
		h.tern.input({ type: "paste", paste: { text: "!" } });
		h.settle();
		expect(h.doc().shape("dock")).toEqual([{ k: "editor", p: { text: "ab\ncd!", cursor: 6 } }]);
	});

	it("keeps pointer focus inside a modal but lets a non-modal sheet yield the keys", async () => {
		const modal = signal(true);
		let inside!: UiNode;
		let composer!: UiNode;
		const h = await mount(() => ({
			dock: <editor ref={node => (composer = node)} />,
			layer: (
				<overlay key="dialog" modal={modal}>
					<input ref={node => (inside = node)} />
				</overlay>
			),
		}));
		h.surface.focus(inside);
		const clickComposer = () => h.fire({ ev: "focus", sf: "s:t", id: h.backend.idOf(composer)! });
		h.settle();
		clickComposer();
		expect(h.surface.focused()).toBe(inside);
		expect(h.doc().focus).toBe(h.backend.idOf(inside)!);
		modal.set(false);
		clickComposer();
		expect(h.surface.focused()).toBe(composer);
		expect(h.doc().focus).toBe(h.backend.idOf(composer)!);
	});

	it("moves focus on an unhandled focus event and routes keys up the focus path", async () => {
		const keys: string[] = [];
		const global: string[] = [];
		let field!: UiNode;
		const h = await mount(
			() => ({
				dock: (
					<col onKey={key => (key.id === "ctrl+s" ? (keys.push(key.id), true) : false)}>
						<input ref={n => (field = n)} text="" />
					</col>
				),
			}),
			{},
			{ onKey: key => (global.push(key.id), true) },
		);
		h.tern.event({ ev: "focus", sf: "s:t", id: "dock/0/0" });
		h.tern.pump();
		expect(h.surface.focused()).toBe(field);
		h.settle();
		expect(h.doc().focus).toBe("dock/0/0");
		h.press("ctrl+s");
		h.press("ctrl+q");
		expect(keys).toEqual(["ctrl+s"]);
		expect(global).toEqual(["ctrl+q"]);
	});

	it("batches handler writes into one frame", async () => {
		const a = signal("a");
		const b = signal("b");
		const h = await mount(() => ({
			main: [<text>{a}</text>, <text>{b}</text>],
			dock: (
				<button
					text="go"
					onAction={() => {
						a.set("A");
						b.set("B");
					}}
				/>
			),
		}));
		const before = h.frames();
		h.fire({ ev: "action", sf: "s:t", id: "dock/0", act: "press" });
		expect(h.frames()).toBe(before + 1);
		expect(h.ops()).toEqual([
			["text", "main/0", "replace", "A"],
			["text", "main/1", "replace", "B"],
		]);
	});
});

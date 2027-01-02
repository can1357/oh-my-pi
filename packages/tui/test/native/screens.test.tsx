/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Pages and sheets on a native host: which surface a layer node is drawn on,
 * what the terminal's focus names, and who sees the keys and events.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createSurface, settle, type Surface, type SurfaceTemplate, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { TspConnection } from "@oh-my-pi/pi-tui/native/connection";
import { NativeSurfaces } from "@oh-my-pi/pi-tui/native/screens";
import { FakeTern, type FakeTernOptions, ManualClock } from "./fake-tern";

interface Harness {
	readonly tern: FakeTern;
	readonly surface: Surface;
	readonly surfaces: NativeSurfaces;
	readonly keys: string[];
	/** Run due timers, acknowledge frames and deliver terminal input until quiet. */
	settle(): void;
	/** Surfaces the terminal holds, by mode. */
	open(mode: string): { id: string; role?: string; title?: string }[];
	press(id: string): void;
}

const harnesses: (Harness & { connection: TspConnection })[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0)) {
		h.surfaces.stop(false);
		h.connection.close();
		h.surface.dispose();
	}
});

async function mount(template: () => SurfaceTemplate, options: FakeTernOptions = {}): Promise<Harness> {
	const tern = new FakeTern(options);
	const clock = new ManualClock();
	const pending = TspConnection.connect(tern, { clock });
	tern.pump();
	const connection = (await pending)!;
	const surface = createSurface(template);
	const keys: string[] = [];
	const surfaces = new NativeSurfaces({
		surface,
		title: "app",
		role: "app.session",
		onKey: key => {
			keys.push(`global:${key.id}`);
			return true;
		},
	});
	const harness = {
		tern,
		surface,
		surfaces,
		connection,
		keys,
		settle() {
			for (let i = 0; i < 20; i++) {
				clock.advance(0);
				tern.pump();
			}
		},
		open(mode: string) {
			const closed = new Set(tern.sent("x").map(close => (close as { id: string }).id));
			return (tern.sent("o") as { id: string; mode: string; role?: string; title?: string }[])
				.filter(open => open.mode === mode && tern.docs.has(open.id) && !closed.has(open.id))
				.map(({ id, role, title }) => ({ id, role, title }));
		},
		press(id: string) {
			tern.input({ type: "key", key: { id, kind: "press", raw: id } });
			harness.settle();
		},
	};
	harnesses.push(harness);
	surfaces.start(connection);
	harness.settle();
	return harness;
}

describe("pages", () => {
	it("covers a parked transcript without replacing its inline history or routing clicks into it", async () => {
		const away = signal(false);
		const calls: string[] = [];
		const h = await mount(
			() => {
				const main = <card key="main-card" head="Main history" onAction={act => calls.push(act)} />;
				const worker = <text key="worker" text="Worker history" />;
				return {
					coverInline: away,
					main: () => (away() ? worker : main),
					dock: <editor key="input" />,
				};
			},
			{ features: ["blobs", "settle", "adopt", "scroll", "inline"] },
		);
		const inline = h.open("inline")[0]!.id;
		const history = h.tern.doc(inline).shape("main");
		const initialFrames = h.tern.frames.length;
		away.set(true);
		h.settle();
		const screen = h.open("screen")[0]!.id;
		// Tern draws it in place of the inline surface rather than as a page over the pane.
		expect(h.tern.sent("o")).toContainEqual(expect.objectContaining({ id: screen, inline: true }));
		expect(h.tern.doc(screen).shape("main")).toEqual([{ k: "text", p: { text: "Worker history" } }]);
		expect(h.tern.doc(screen).shape("dock")).toEqual(h.tern.doc(inline).shape("dock"));
		expect(h.tern.doc(inline).shape("main")).toEqual(history);
		h.tern.event({ ev: "action", sf: inline, id: "main/main-card", act: "open" });
		h.settle();
		expect(calls).toEqual([]);

		away.set(false);
		h.settle();
		expect(h.open("screen")).toEqual([]);
		expect(h.tern.doc(inline).shape("main")).toEqual(history);
		expect(h.tern.frames.slice(initialFrames).filter(frame => frame.sf === inline)).toEqual([]);
		expect(h.tern.errors).toEqual([]);
	});

	it("gives a covered transcript back the rows the terminal evicted meanwhile, but not ones evicted in sight", async () => {
		const away = signal(false);
		const h = await mount(
			() => {
				const main = [<text key="old" ref={settle} text="Old" />, <text key="last" ref={settle} text="Last" />];
				const worker = <text key="worker" text="Worker history" />;
				return {
					coverInline: away,
					main: () => (away() ? worker : main),
					dock: <editor key="input" />,
				};
			},
			{ features: ["blobs", "settle", "adopt", "scroll", "inline"] },
		);
		const inline = h.open("inline")[0]!.id;
		const history = h.tern.doc(inline).shape("main");
		const evictOldest = (): void => {
			expect(h.tern.doc(inline).apply([["del", "main/old"]])).toEqual([]);
			h.tern.event({ ev: "gone", sf: inline, ids: ["main/old"] });
			h.settle();
		};
		const visitWorker = (whileAway?: () => void): void => {
			away.set(true);
			h.settle();
			whileAway?.();
			away.set(false);
			h.settle();
		};
		visitWorker(evictOldest);
		expect(h.tern.doc(inline).shape("main")).toEqual(history);
		expect(h.tern.doc(inline).settled.has("main/old")).toBe(true);

		evictOldest();
		visitWorker();
		expect(h.tern.doc(inline).shape("main")).toEqual([{ k: "text", p: { text: "Last" } }]);
		expect(h.tern.errors).toEqual([]);
	});

	it("shows a parked transcript's replacement inline when the terminal cannot draw a screen in its place", async () => {
		const away = signal(false);
		const h = await mount(() => ({
			coverInline: away,
			main: () => (away() ? <text key="worker" text="Worker history" /> : <text key="main" text="Main history" />),
			dock: <editor key="input" />,
		}));
		const inline = h.open("inline")[0]!.id;
		away.set(true);
		h.settle();
		expect(h.open("screen")).toEqual([]);
		expect(h.tern.doc(inline).shape("main")).toEqual([{ k: "text", p: { text: "Worker history" } }]);

		away.set(false);
		h.settle();
		expect(h.tern.doc(inline).shape("main")).toEqual([{ k: "text", p: { text: "Main history" } }]);
		expect(h.tern.errors).toEqual([]);
	});

	it("draws a page on a screen surface of its own and resumes the session surface when it closes", async () => {
		const note = signal("before");
		const page = signal(false);
		const h = await mount(() => ({
			main: <text key="note" text={note} />,
			dock: <editor key="field" text="" cursor={0} />,
			layer: () =>
				page() ? (
					<overlay key="page" size="full" role="app.screen" page={{ role: "app.rewind", dock: 1 }}>
						<text key="replica" text="replica" />
						<row key="bar" role="app.rewind.bar" />
					</overlay>
				) : null,
		}));
		const inline = h.open("inline")[0]!;
		expect(inline).toEqual({ id: inline.id, role: "app.session", title: "app" });
		expect(h.open("screen")).toEqual([]);

		page.set(true);
		note.set("changed under the page");
		h.settle();
		const screen = h.open("screen")[0]!;
		expect(screen).toEqual({ id: screen.id, role: "app.rewind", title: "app" });
		expect(h.tern.doc(screen.id).shape("main")).toEqual([{ k: "text", p: { text: "replica" } }]);
		expect(h.tern.doc(screen.id).shape("dock")).toEqual([{ k: "row", p: { role: "app.rewind.bar" } }]);
		// The page is no sheet of the session, and the covered session surface is left as it was.
		expect(h.tern.doc(inline.id).shape("layer")).toEqual([]);
		expect(h.tern.doc(inline.id).shape("main")).toEqual([{ k: "text", p: { text: "before" } }]);

		page.set(false);
		h.settle();
		expect(h.open("screen")).toEqual([]);
		expect(h.tern.doc(inline.id).shape("main")).toEqual([{ k: "text", p: { text: "changed under the page" } }]);
		expect(h.tern.errors).toEqual([]);
	});

	it("gives the page's handlers the keys and events of what it holds", async () => {
		const seen: string[] = [];
		let field: UiNode | undefined;
		const h = await mount(() => ({
			dock: <editor key="composer" text="" cursor={0} />,
			layer: (
				<overlay
					key="page"
					size="full"
					page={{}}
					onKey={pressed => {
						seen.push(`page:${pressed.id}`);
						return pressed.id === "q";
					}}
					onAction={act => seen.push(`act:${act}`)}
				>
					<text
						key="close"
						text="Close"
						actions={{ click: "close" }}
						ref={node => {
							field = node;
						}}
					/>
				</overlay>
			),
		}));
		h.surface.focus(field!);
		h.settle();
		h.press("q");
		h.press("x");
		expect(seen).toEqual(["page:q", "page:x"]);
		expect(h.keys).toEqual(["global:x"]);

		const screen = h.open("screen")[0]!;
		// A page without a role of its own is styled as the session it belongs to.
		expect(screen.role).toBe("app.session");
		const close = [...h.tern.doc(screen.id).nodes.values()].find(node => node.k === "text")!;
		h.tern.event({ ev: "action", sf: screen.id, id: close.id, act: "close" });
		h.settle();
		expect(seen.at(-1)).toBe("act:close");
	});

	it("sends a page's lone picker as a sheet of the session and keeps the wrapper on its key path", async () => {
		const seen: string[] = [];
		let menu: UiNode | undefined;
		const h = await mount(() => ({
			layer: (
				<overlay
					key="menu"
					size="full"
					role="app.screen"
					page={{}}
					ref={node => (menu = node)}
					onKey={pressed => {
						seen.push(pressed.id);
						return true;
					}}
				>
					<picker key="models" title="Models" items={[]} />
				</overlay>
			),
		}));
		h.surface.focus(menu!);
		h.settle();
		expect(h.open("screen")).toEqual([]);
		const inline = h.open("inline")[0]!;
		expect(h.tern.doc(inline.id).shape("layer")).toEqual([{ k: "picker", p: { title: "Models", items: [] } }]);
		h.press("down");
		expect(seen).toEqual(["down"]);
		expect(h.keys).toEqual([]);
	});
});

describe("terminal focus", () => {
	it("names the first text field under the focused node, and nothing when it holds none", async () => {
		const editing = signal(false);
		let sheet: UiNode | undefined;
		const h = await mount(() => ({
			dock: <editor key="composer" text="" cursor={0} />,
			layer: (
				<overlay key="sheet" anchor="center" size="md" modal ref={node => (sheet = node)}>
					<text key="title" text="Rename" />
					{() => (editing() ? <input key="name" text="draft" cursor={5} /> : null)}
				</overlay>
			),
		}));
		const doc = h.tern.doc(h.open("inline")[0]!.id);
		h.surface.focus(sheet!);
		h.settle();
		expect(doc.focus).toBeNull();

		editing.set(true);
		h.settle();
		expect(doc.nodes.get(doc.focus ?? "")?.k).toBe("input");
	});
});

describe("narrow panes", () => {
	const tall = (rows: number) => Array.from({ length: rows }, (_, i) => <text key={`r${i}`} text={`row ${i}`} />);
	const sheetSize = (h: Harness): unknown => {
		const layer = h.tern.doc(h.open("inline")[0]!.id).shape("layer") as { p: { size?: string } }[];
		return layer[0]?.p.size;
	};

	it("fills the pane with a centered sheet once its content is tall, keeps it full, and leaves a short one floating", async () => {
		const rows = signal(20);
		const template = () => ({
			layer: (
				<overlay key="sheet" anchor="center" size="lg" modal>
					{() => tall(rows())}
				</overlay>
			),
		});
		const narrow = await mount(template, { cols: 80 });
		expect(sheetSize(narrow)).toBe("full");
		rows.set(2);
		narrow.settle();
		expect(sheetSize(narrow)).toBe("full");
		expect(sheetSize(await mount(template, { cols: 80 }))).toBe("lg");

		rows.set(20);
		expect(sheetSize(await mount(template, { cols: 120 }))).toBe("lg");
	});

	it("floats a filled sheet again once the pane is wide, and fills it when narrow again", async () => {
		const h = await mount(
			() => ({
				layer: (
					<overlay key="sheet" anchor="center" size="lg" modal>
						{tall(20)}
					</overlay>
				),
			}),
			{ cols: 80 },
		);
		const resize = (cols: number) => {
			h.tern.event({ ev: "resize", cols });
			h.settle();
			return sheetSize(h);
		};
		expect(sheetSize(h)).toBe("full");
		expect(resize(100)).toBe("lg");
		expect(resize(99)).toBe("full");
	});

	it("counts sparks and heatmap legends as one line, and a calendar heatmap as its rows", async () => {
		const sheet = (calendar: boolean) => () => ({
			layer: (
				<overlay key="sheet" anchor="center" size="lg" modal>
					{tall(8)}
					<row key="figure">
						<text text="$12" />
						<chart kind="spark" series={[{ value: 1 }, { value: 2 }]} />
					</row>
					<chart key="legend" kind="heatmap" cells={[[0, 0.5, 1]]} />
					{calendar && <chart key="calendar" kind="heatmap" cells={Array.from({ length: 7 }, () => [0, 1])} />}
				</overlay>
			),
		});
		expect(sheetSize(await mount(sheet(false), { cols: 80 }))).toBe("lg");
		expect(sheetSize(await mount(sheet(true), { cols: 80 }))).toBe("full");
	});
});

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `startHost` in a Tern pane (`TERM_PROGRAM=tern`): the surface opens natively
 * right after the driver starts, before the `hello` reply (a loaded machine
 * reads it late), adopts the reply when it comes, and falls back to rows when
 * the terminal never confirms it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import {
	createSurface,
	type Host,
	type HostOptions,
	nativeRendering,
	nativeTspConnection,
	type Surface,
	signal,
	startHost,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { encodeTspJson } from "@oh-my-pi/pi-tui/native/apc";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

class Stdin extends EventEmitter {
	readonly isTTY = true;
	isRaw = false;
	setRawMode(mode: boolean): this {
		this.isRaw = mode;
		return this;
	}
	resume(): this {
		return this;
	}
	pause(): this {
		return this;
	}
}

const DA1 = "\x1b[?62c";
const HELLO_REPLY = encodeTspJson("r", { r: "hello", v: 1, term: "tern", kinds: ["col", "text"], hour12: true });

/** `output` without its APC strings (TSP messages): what the terminal shows as rows. */
const rows = (output: string) => output.replace(/\x1b_[\s\S]*?\x1b\\/g, "");

const running: { host: Host; surface: Surface }[] = [];
afterEach(async () => {
	for (const { host, surface } of running.splice(0)) {
		await host.stop();
		surface.dispose();
	}
});

/** Starts a host on in-memory streams whose terminal answers nothing until the test feeds `stdin`. */
async function launch(
	surface: Surface,
	stdin: Stdin,
	options: { env?: Record<string, string>; probeTimeoutMs?: number; write?: (data: string) => void } & Pick<
		HostOptions,
		"screen" | "signal"
	> = {},
	beforeReady?: () => void,
): Promise<Host> {
	const { env = {}, probeTimeoutMs = 1, write = () => {}, screen, signal } = options;
	const starting = startHost({
		surface,
		...(screen ? { screen } : {}),
		...(signal ? { signal } : {}),
		theme: () => loadThemeSync("dark"),
		driver: {
			env,
			platform: "darwin",
			conpty: false,
			tmux: () => null,
			probeTimeoutMs,
			sink: {
				write,
				flush: () => Promise.resolve(),
				onIdle: callback => {
					callback();
					return () => {};
				},
				discardQueued: () => {},
			},
			stdin,
			stdout: Object.assign(new EventEmitter(), { columns: 40, rows: 10 }),
			events: new EventEmitter(),
		},
	});
	beforeReady?.();
	const host = await starting;
	running.push({ host, surface });
	return host;
}

async function start(env: Record<string, string>, screen?: HostOptions["screen"]) {
	const stdin = new Stdin();
	const writes: string[] = [];
	const surface = createSurface(() => ({ main: <text>hello there</text> }));
	const host = await launch(surface, stdin, { env, screen, write: data => void writes.push(data) });
	let changes = 0;
	host.onChange(() => changes++);
	const out = () => writes.join("");
	return {
		host,
		out,
		/** TSP messages of `verb` written so far. */
		sent: (verb: string) => out().split(`\x1b_tsp;${verb};`).length - 1,
		feed: (data: string) => stdin.emit("data", Buffer.from(data)),
		raw: () => stdin.isRaw,
		changes: () => changes,
	};
}

const TERN = { TERM_PROGRAM: "tern" };

describe("startHost optimistic native start in a Tern pane", () => {
	it("does not consult terminal fullscreen preferences or emit terminal controls for transcript actions on Tern", async () => {
		const h = await start(TERN, () => {
			throw new Error("terminal option read on Tern");
		});
		h.feed(HELLO_REPLY + DA1.repeat(3));
		await Bun.sleep(5);
		const before = h.out();
		expect([h.host.openSearch(), h.host.copySelection(), h.host.scroll("previous-prompt")]).toEqual([
			false,
			false,
			false,
		]);
		expect(h.out()).toBe(before);
		expect(before).not.toContain("\x1b[?1049h");
	});

	it("renders natively before the hello reply and stays native once it arrives", async () => {
		const h = await start(TERN);
		// Nothing answered yet: the surface is already open and drawn natively.
		expect([h.host.native, nativeRendering(), h.host.hour12, h.sent("o")]).toEqual([true, true, undefined, 1]);
		await Bun.sleep(5);
		expect(h.sent("f")).toBeGreaterThanOrEqual(1);
		// Drawn by the terminal from the frame, not painted as rows.
		expect(rows(h.out())).not.toContain("hello there");

		// The reply, then the DA1 sentinels of the startup probes, in order.
		h.feed(HELLO_REPLY);
		h.feed(DA1 + DA1 + DA1);
		expect([h.host.native, h.host.hour12, h.changes()]).toEqual([true, true, 1]);
		// Past the confirm deadline: still native, the surface never reopened.
		await Bun.sleep(1100);
		expect([h.host.native, h.sent("o"), h.sent("x")]).toEqual([true, 1, 0]);
	});

	it("closes before lending the tty to a child, reopens on return, and drains again on normal exit", async () => {
		const h = await start(TERN);
		h.feed(HELLO_REPLY + DA1.repeat(3));
		const suspended = h.host.suspend(async () => {
			expect(h.sent("x")).toBe(1);
			expect(h.raw()).toBe(false);
		});
		expect(h.sent("x")).toBe(1);
		expect(h.raw()).toBe(true);
		h.feed(DA1);
		await suspended;
		expect(h.sent("o")).toBe(2);
		expect(h.raw()).toBe(true);
		h.feed(HELLO_REPLY + DA1.repeat(3));
		const stopped = h.host.stop();
		expect(h.sent("x")).toBe(2);
		expect(h.out().endsWith("\x1b[c")).toBe(true);
		h.feed(DA1);
		await stopped;
		expect(h.raw()).toBe(false);
	});

	it("falls back to rows when DA1 answers before any hello reply", async () => {
		const h = await start(TERN);
		expect(h.host.native).toBe(true);
		h.feed(DA1 + DA1 + DA1);
		expect([h.host.native, nativeRendering(), h.changes()]).toEqual([false, false, 1]);
		expect(h.out()).toContain('\x1b_tsp;x;{"id"');
		await Bun.sleep(40);
		expect(rows(h.out())).toContain("hello there");
	});

	it("never opens the surface when DA1 answers the hello batch while the driver starts", async () => {
		// A terminal that inherited TERM_PROGRAM=tern from a Tern shell; xterm.js prints APC bodies holding non-ASCII.
		const stdin = new Stdin();
		const writes: string[] = [];
		const surface = createSurface(() => ({ main: <text>hello there</text> }));
		const host = await launch(
			surface,
			stdin,
			{ env: TERN, probeTimeoutMs: 50, write: data => void writes.push(data) },
			() => stdin.emit("data", Buffer.from(DA1 + DA1 + DA1)),
		);
		expect(host.native).toBe(false);
		expect(writes.join("")).not.toContain("\x1b_tsp;o;");
	});

	it("falls back to rows when the terminal answers an unsupported version", async () => {
		const h = await start(TERN);
		h.feed(encodeTspJson("r", { r: "hello", v: 2, term: "tern", kinds: [] }));
		expect(h.host.native).toBe(false);
	});

	it("falls back to rows when no reply comes within the confirm deadline", async () => {
		const h = await start(TERN);
		await Bun.sleep(900);
		expect(h.host.native).toBe(true);
		await Bun.sleep(300);
		expect(h.host.native).toBe(false);
	});

	it.each([
		["outside Tern", {}],
		["in a Tern pane whose multiplexer swallows the hello", { ...TERN, HERDR_ENV: "1" }],
	])("renders rows %s", async (_, env) => {
		const h = await start(env);
		expect(h.host.native).toBe(false);
		expect(h.sent("o")).toBe(0);
	});
});

describe("startHost native surface ownership", () => {
	it("publishes nothing for a start cancelled while its handshake was pending", async () => {
		const stdin = new Stdin();
		const surface = createSurface(() => ({ main: <text>stale</text> }));
		const cancelled = new AbortController();
		let answering = false;
		const starting = launch(
			surface,
			stdin,
			{
				env: TERN,
				probeTimeoutMs: 5_000,
				signal: cancelled.signal,
				// Once released, the terminal answers each later probe: handing the terminal back waits on one.
				write: data => {
					if (answering && data.includes("\x1b[c")) queueMicrotask(() => stdin.emit("data", Buffer.from(DA1)));
				},
			},
			() => cancelled.abort(),
		);
		const h = await start(TERN);
		h.feed(HELLO_REPLY + DA1.repeat(3));
		const connection = nativeTspConnection();
		expect([h.host.native, connection === undefined]).toEqual([true, false]);
		answering = true;
		stdin.emit("data", Buffer.from(HELLO_REPLY + DA1.repeat(3)));
		await expect(starting).rejects.toThrow("terminal stopped during startup");
		surface.dispose();
		expect([nativeRendering(), nativeTspConnection() === connection]).toEqual([true, true]);
	});

	it("leaves a newer host's native surface published when an older one stops", async () => {
		const older = await start(TERN);
		const newer = await start(TERN);
		// Both terminals confirm their surfaces, so neither falls back to rows meanwhile.
		older.feed(HELLO_REPLY + DA1.repeat(3));
		newer.feed(HELLO_REPLY + DA1.repeat(3));
		const connection = nativeTspConnection();
		expect([newer.host.native, connection === undefined]).toEqual([true, false]);
		const stopping = older.host.stop();
		older.feed(DA1);
		await stopping;
		expect([nativeRendering(), nativeTspConnection() === connection]).toEqual([true, true]);
	});
});

describe("startHost in a plain terminal", () => {
	it("keeps keys typed while the terminal is probed for the focused editor", async () => {
		// A user typing as soon as omp starts: the keys arrive before any renderer listens.
		const stdin = new Stdin();
		const text = signal("");
		let field!: UiNode;
		const surface = createSurface(() => ({
			dock: (
				<editor
					ref={node => (field = node)}
					text={text}
					onEdit={edit => {
						if (edit.type === "edit") text.set(text().slice(0, edit.from) + edit.text + text().slice(edit.to));
					}}
				/>
			),
		}));
		surface.focus(field);
		const host = await launch(surface, stdin, { probeTimeoutMs: 50 }, () => {
			stdin.emit("data", Buffer.from("hi"));
			stdin.emit("data", Buffer.from(DA1 + DA1 + DA1));
		});
		expect(host.native).toBe(false);
		expect(text()).toBe("hi");
	});
});

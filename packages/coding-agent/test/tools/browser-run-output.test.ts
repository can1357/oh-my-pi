import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import { formatSelectorMatchHint } from "@oh-my-pi/pi-coding-agent/tools/browser/selector-wait";
import { type HandleOpGuard, toActionableHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import type { ElementHandle } from "puppeteer-core";

// Regression coverage for the invisible-output failure mode: `console.log` and
// `print` reach the runtime as `onText` chunks, which the browser
// embedders used to route to the debug log only — the tool result showed a bare
// "Ran code on tab" while the displayed text vanished.
describe("browser run output — stream text reaches the tool result", () => {
	it("surfaces buffered stream text as a display entry on finish", () => {
		const output = new RunOutput();
		output.pushText("plain string via print()\n");
		output.pushText("console.log line\n");

		expect(output.finish()).toEqual([{ type: "text", text: "plain string via print()\nconsole.log line" }]);
	});

	it("adds nothing for views, whose text is already in the stream", () => {
		const output = new RunOutput();
		output.pushText("{ a: 1 }\n");
		output.pushDisplay({ type: "view", text: "{ a: 1 }\n", view: { kind: "json", value: { a: 1 } } });

		expect(output.finish()).toEqual([{ type: "text", text: "{ a: 1 }" }]);
	});

	it("flushes pending text before pre-built entries (screenshot captions) and emits images verbatim", () => {
		const output = new RunOutput();
		output.pushText("shot incoming\n");
		output.push({ type: "image", data: "aGk=", mimeType: "image/png" });
		output.pushDisplay({ type: "image", data: "eW8=", mimeType: "image/webp" });

		expect(output.finish()).toEqual([
			{ type: "text", text: "shot incoming" },
			{ type: "image", data: "aGk=", mimeType: "image/png" },
			{ type: "image", data: "eW8=", mimeType: "image/webp" },
		]);
	});

	it("returns no entries when nothing was displayed", () => {
		expect(new RunOutput().finish()).toEqual([]);
	});
});

function fillableStub() {
	const node = { value: "old", focused: false };
	const stub = {
		evaluate: async (fn: (el: unknown, ...args: unknown[]) => unknown, ...args: unknown[]) =>
			fn(
				{
					get value() {
						return node.value;
					},
					set value(v: string) {
						node.value = v;
					},
					focus: () => {
						node.focused = true;
					},
					matches: () => false,
					getRootNode() {
						return { activeElement: this };
					},
				},
				...args,
			),
		type: async () => {},
		remoteObject: () => ({ objectId: "field" }),
		frame: {
			client: { send: async () => ({}) },
			page: () => ({
				keyboard: {
					sendCharacter: async (text: string) => {
						node.value += text;
					},
				},
			}),
		},
	} as unknown as ElementHandle;
	return { node, stub };
}

// Regression (#9535): handles from tab.id()/tab.ref()/tab.waitFor() used to return raw
// puppeteer methods that ran outside the per-op guard, so a stalled `(await tab.id(n)).click()`
// consumed the whole 30s cell instead of failing fast with a named per-op error. A guard now
// routes each interactive method through the same fail-fast wrapper as tab.click(selector).
describe("browser handle enrichment — guarded actions", () => {
	// Minimal stand-in for #runOp: names the op, installs a per-op deadline, and rewrites an
	// abort into the same `<label> timed out after <ms>ms` shape the real guard surfaces.
	const makeGuard = (perOpMs: number): { guard: HandleOpGuard; labels: string[] } => {
		const labels: string[] = [];
		const guard: HandleOpGuard = (label, fn) => {
			labels.push(label);
			const timeout = AbortSignal.timeout(perOpMs);
			return fn(timeout).catch((err: unknown) => {
				if (timeout.aborted) throw new Error(`${label} timed out after ${perOpMs}ms`);
				throw err;
			});
		};
		return { guard, labels };
	};

	// handle.click() resolves a stable, unoccluded click point (boundingBox + the
	// actionability probe), checks the page has not replaced the element, watches
	// for the page receiving the click, and then dispatches through the page mouse,
	// so a stub stands in for those seams rather than a raw `click` method. The
	// watch's in-page state reports the element attached and the click delivered.
	// The element sits in the main frame, which outlives any press.
	/** A clickable handle whose page's mouse press is `mousePress`; the move before it and the release succeed. */
	const clickableStub = (mousePress: () => Promise<void>, extra: Record<string, unknown> = {}): ElementHandle => {
		const page = {
			mouse: { move: async () => {}, down: mousePress, up: async () => {} },
			mainFrame: () => frame,
		};
		const frame = { page: () => page, client: new EventEmitter() };
		return {
			boundingBox: async () => ({ x: 10, y: 10, width: 20, height: 20 }),
			evaluate: async () => ({ ok: true, x: 20, y: 20 }),
			evaluateHandle: async () => ({
				evaluate: async (fn: (state: unknown) => unknown) =>
					fn({ detached: false, delivered: () => true, stop: () => {} }),
				dispose: async () => {},
			}),
			frame,
			type: async () => {},
			dispose: async () => {},
			...extra,
		} as unknown as ElementHandle;
	};

	it("invalidates a timed-out handle before rejecting and blocks a caught retry", async () => {
		let clicks = 0;
		let disposed = false;
		let cacheCleared = false;
		const stalled = Promise.withResolvers<void>();
		const stub = clickableStub(
			() => {
				clicks++;
				return stalled.promise;
			},
			{
				dispose: async () => {
					disposed = true;
				},
			},
		);
		const { guard, labels } = makeGuard(50);
		const handle = toActionableHandle(stub, guard, async () => {
			cacheCleared = true;
		});

		await expect(handle.click()).rejects.toThrow("handle.click() timed out after 50ms");
		expect(labels).toEqual(["handle.click()"]);
		expect(disposed).toBe(true);
		expect(cacheCleared).toBe(true);
		await expect(handle.click()).rejects.toThrow("this handle was invalidated after handle.click() timed out");
		expect(clicks).toBe(1);
	});

	it("stops handle.type() before dispatching more characters after timeout", async () => {
		const typed: string[] = [];
		const firstStarted = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const firstFinished = Promise.withResolvers<void>();
		const stub = {
			type: async () => {},
			evaluate: async (fn: (el: unknown, ...args: unknown[]) => unknown, ...args: unknown[]) =>
				fn(
					{
						focus: () => {},
						matches: () => false,
						getRootNode() {
							return { activeElement: this };
						},
					},
					...args,
				),
			frame: {
				page: () => ({
					keyboard: {
						type: async (character: string) => {
							firstStarted.resolve();
							await releaseFirst.promise;
							typed.push(character);
							firstFinished.resolve();
						},
					},
				}),
			},
			dispose: async () => {},
		} as unknown as ElementHandle;
		const deadline = new AbortController();
		const guard: HandleOpGuard = (_label, fn) => fn(deadline.signal);
		const action = toActionableHandle(stub, guard).type("abc");

		await firstStarted.promise;
		deadline.abort(new Error("action deadline"));
		await expect(action).rejects.toThrow("action deadline");
		releaseFirst.resolve();
		await firstFinished.promise;

		expect(typed).toEqual(["a"]);
	});

	it("passes arguments and return values through the guarded method unchanged", async () => {
		const received: unknown[][] = [];
		const stub = {
			drag: async (...args: unknown[]) => {
				received.push(args);
				return { items: [], dragOperationsMask: 1 };
			},
			type: async () => {},
			evaluate: async () => {},
		} as unknown as ElementHandle;
		const { guard, labels } = makeGuard(1_000);

		// The handle is the same object, enriched in place; Puppeteer types `drag()`'s `this` as its own handle.
		toActionableHandle(stub, guard);
		expect(await stub.drag({ x: 1, y: 2 })).toEqual({ items: [], dragOperationsMask: 1 });
		expect(received).toEqual([[{ x: 1, y: 2 }]]);
		expect(labels).toEqual(["handle.drag()"]);
	});

	it.each(["drag", "touchStart"])("times out a stalled handle.%s()", async method => {
		const stub = {
			[method]: () => Promise.withResolvers<void>().promise,
			type: async () => {},
			evaluate: async () => {},
			dispose: async () => {},
		} as unknown as ElementHandle;
		const { guard, labels } = makeGuard(50);
		const handle = toActionableHandle(stub, guard) as unknown as Record<string, () => Promise<void>>;
		await expect(handle[method]!()).rejects.toThrow(`handle.${method}() timed out after 50ms`);
		expect(labels).toEqual([`handle.${method}()`]);
	});

	it.each([true, false])("clears the focused field when filling (operation guard: %p)", async guarded => {
		const { node, stub } = fillableStub();
		const { guard, labels } = makeGuard(1_000);
		await toActionableHandle(stub, guarded ? guard : undefined).fill("fresh");
		expect(node).toEqual({ value: "fresh", focused: true });
		expect(labels).toEqual(guarded ? ["handle.fill()"] : []);
	});

	it("rewraps a cached handle from its original methods for each browser run", async () => {
		let clicks = 0;
		const stub = clickableStub(async () => {
			clicks++;
		});
		const firstLabels: string[] = [];
		const firstGuard: HandleOpGuard = (label, fn) => {
			firstLabels.push(label);
			return fn(AbortSignal.abort(new Error("first run ended")));
		};
		const secondLabels: string[] = [];
		const secondGuard: HandleOpGuard = (label, fn) => {
			secondLabels.push(label);
			return fn(new AbortController().signal);
		};

		toActionableHandle(stub, firstGuard);
		await toActionableHandle(stub, secondGuard).click();

		expect(clicks).toBe(1);
		expect(firstLabels).toEqual([]);
		expect(secondLabels).toEqual(["handle.click()"]);
	});

	it("does not dispatch through a handle retained after its browser run ended", async () => {
		let clicks = 0;
		const stub = {
			click: async () => {
				clicks++;
			},
			type: async () => {},
			evaluate: async () => {},
		} as unknown as ElementHandle;
		const guard: HandleOpGuard = (_label, fn) => fn(AbortSignal.abort(new Error("run ended")));

		await expect(toActionableHandle(stub, guard).click()).rejects.toThrow("Operation aborted");
		expect(clicks).toBe(0);
	});
});

// A selector op's fail-fast timeout must diagnose *why*: a missing element (consent
// wall, wrong page) needs a different recovery than a present-but-unactionable one.
describe("browser selector timeout hint", () => {
	it("points at observe/ariaSnapshot when nothing matches", () => {
		expect(formatSelectorMatchHint(0)).toContain("matches no elements");
		expect(formatSelectorMatchHint(0)).toContain("tab.observe()");
	});

	it("reports the match count when elements exist but the action stalled", () => {
		const hint = formatSelectorMatchHint(3);
		expect(hint).toContain("3 element(s)");
		expect(hint).toContain("hidden or covered");
	});
});

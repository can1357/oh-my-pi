import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { JsRuntime } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	callInProcessTab,
	type InProcessRunContext,
	type InProcessRunTab,
	runInProcessTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/in-process-run";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import type { SessionSnapshot } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type FakeAnswer, startFakeDaemon } from "./tern-fake-daemon";

const describeCall = (fn: unknown, args: unknown[]) => ({
	fnType: typeof fn,
	fnSource: typeof fn === "function" ? fn.toString() : fn,
	args,
});

const tabs: FakeTab[] = [];

/** A backend tab (Tern, WebKit, cmux) whose `tab.run` code executes in this process. */
class FakeTab implements InProcessRunTab {
	readonly runLabel = "fake-run";
	readonly page = {};
	readonly browser = {};
	rendererFailure?: Error;
	#runtime: JsRuntime | undefined;
	runtimeCreated = 0;
	discarded = 0;
	contexts: InProcessRunContext[] = [];
	navigatedUrls: string[] = [];
	recordedCalls: Array<{ method: string; args: unknown[] }> = [];

	constructor() {
		tabs.push(this);
	}

	ensureRuntime(session: SessionSnapshot): JsRuntime {
		if (!this.#runtime) {
			this.runtimeCreated++;
			this.#runtime = new JsRuntime({ initialCwd: session.cwd, sessionId: `fake-${crypto.randomUUID()}` });
		}
		return this.#runtime;
	}

	setRunContext(context: InProcessRunContext): void {
		this.contexts.push(context);
	}

	clearRunContext(): void {}

	discardRuntime(): void {
		this.discarded++;
		this.#runtime?.dispose();
		this.#runtime = undefined;
	}

	async goto(url: string): Promise<void> {
		this.navigatedUrls.push(url);
	}

	async evaluate(fn: unknown, ...args: unknown[]): Promise<unknown> {
		this.recordedCalls.push({ method: "evaluate", args: [fn, ...args] });
		return describeCall(fn, args);
	}

	async waitFor(selector: string, opts?: { timeout?: number }): Promise<object | null> {
		this.recordedCalls.push({ method: "waitFor", args: [selector, opts] });
		return selector === "#present" ? {} : null;
	}

	async id(_n: number): Promise<object> {
		return { evaluate: async (fn: unknown, ...args: unknown[]) => describeCall(fn, args) };
	}

	async frame(_selector: string): Promise<object> {
		return {
			waitFor: async (target: string, opts?: { timeout?: number }) => {
				this.recordedCalls.push({ method: "frame.waitFor", args: [target, opts] });
				return true;
			},
		};
	}

	async click(selector: string): Promise<void> {
		if (selector === "#hang") await Promise.withResolvers<void>().promise;
	}
}

const snapshot: SessionSnapshot = { cwd: process.cwd() };
const session = { cwd: process.cwd() } as ToolSession;
const globals = globalThis as Record<string, unknown>;
const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	for (const tab of tabs.splice(0)) tab.discardRuntime();
});

function run(tab: FakeTab, code: string, timeoutMs = 5_000, extra: { session?: ToolSession; tabName?: string } = {}) {
	return runInProcessTab(tab, { code, timeoutMs, session, snapshot, ...extra });
}

function call(tab: FakeTab, chain: Array<{ method: string; args: unknown[] }>, timeoutMs = 5_000) {
	return callInProcessTab(tab, { chain, timeoutMs, snapshot });
}

/** Run code that signals `started` and then parks the shared realm until `release` resolves. */
function holdingCode(result = "'held'") {
	const key = `__inProcessHold${crypto.randomUUID().replaceAll("-", "")}`;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	globals[key] = { started: started.resolve, release: release.promise };
	cleanups.push(() => {
		release.resolve();
		delete globals[key];
	});
	const code = `globalThis.${key}.started(); await globalThis.${key}.release; return ${result};`;
	return { code, started: started.promise, release: release.resolve };
}

describe("in-process browser runs", () => {
	it("runs code of different tabs at once by taking turns in the shared realm", async () => {
		const hold = holdingCode("1");
		const runs = Promise.all([run(new FakeTab(), hold.code), run(new FakeTab(), "return 2;")]);
		await hold.started;
		hold.release();
		expect((await runs).map(result => result.returnValue)).toEqual([1, 2]);
	});

	it("frees the realm for other tabs when a run never settles", async () => {
		const hung = new FakeTab();
		// The run's own budget is the timer under test: a short real one.
		await expect(run(hung, "await Promise.withResolvers().promise;", 100)).rejects.toThrow("timed out after 100ms");
		expect(hung.discarded).toBe(1);
		expect((await run(new FakeTab(), "return 3;")).returnValue).toBe(3);
	});

	it("runs direct helper calls on another tab immediately while a tab.run holds the shared realm", async () => {
		const hold = holdingCode("'done'");
		const blockedRun = run(new FakeTab(), hold.code, 5_000, { tabName: "webcss" });
		await hold.started;
		const caller = new FakeTab();
		await call(caller, [{ method: "goto", args: ["http://127.0.0.1:3921/ascii.html"] }]);
		expect(caller.navigatedUrls).toEqual(["http://127.0.0.1:3921/ascii.html"]);
		expect(caller.runtimeCreated).toBe(0);
		hold.release();
		expect((await blockedRun).returnValue).toBe("done");
	});

	it("materializes a literal-wrapped marker as plain data, never as a function", async () => {
		const tab = new FakeTab();
		await call(tab, [
			{
				method: "evaluate",
				args: [{ __omp_fn: "value => value" }, { __omp_lit: { __omp_fn: "() => globalThis.pwned = 1" } }],
			},
		]);
		expect(tab.recordedCalls.at(-1)?.args[1]).toEqual({ __omp_fn: "() => globalThis.pwned = 1" });
	});

	it("materializes functions, regexes, wait sentinels, presence booleans, and one-hop handle calls", async () => {
		const tab = new FakeTab();
		const evaluated = await call(tab, [
			{
				method: "evaluate",
				args: [
					{ __omp_fn: "(a, b) => a + b // trailing comment" },
					{ filter: { __omp_re: { source: "woff2", flags: "i" } } },
				],
			},
		]);
		const [fnArg, secondArg] = tab.recordedCalls.at(-1)!.args as [() => unknown, { filter: RegExp }];
		expect(fnArg.toString()).toBe("(a, b) => a + b");
		expect(secondArg.filter).toEqual(/woff2/i);
		expect(isRecord(evaluated.returnValue) && evaluated.returnValue.fnType).toBe("function");

		expect(
			(await call(tab, [{ method: "waitFor", args: ["#present", { timeout: Number.POSITIVE_INFINITY }] }]))
				.returnValue,
		).toBe(true);
		expect(tab.recordedCalls.at(-1)?.args).toEqual(["#present", { timeout: 0 }]);
		expect((await call(tab, [{ method: "waitFor", args: ["#missing"] }])).returnValue).toBe(false);

		const elEval = await call(tab, [
			{ method: "id", args: [5] },
			{ method: "evaluate", args: ["node => node.textContent", "extra"] },
		]);
		expect(elEval.returnValue).toEqual({ fnType: "function", fnSource: "node => node.textContent", args: ["extra"] });

		const frameWait = await call(tab, [
			{ method: "frame", args: ["#pay"] },
			{ method: "waitFor", args: ["#btn", { timeout: Number.POSITIVE_INFINITY }] },
		]);
		expect(frameWait.returnValue).toBe(true);
		expect(tab.recordedCalls.at(-1)?.args).toEqual(["#btn", { timeout: 0 }]);

		tab.rendererFailure = new ToolError("renderer unresponsive");
		await expect(call(tab, [{ method: "goto", args: ["https://example.test"] }])).rejects.toThrow(
			"renderer unresponsive",
		);
		tab.rendererFailure = undefined;
		await expect(call(tab, [{ method: "click", args: ["#hang"] }], 50)).rejects.toThrow(
			"timed out after 50ms (stalled on tab.click())",
		);
	});

	it("names the blocking tab and agent when a queued tab.run times out before starting", async () => {
		const hold = holdingCode("'ok'");
		const subagentSession = { cwd: process.cwd(), getAgentId: () => "WebCssSplit" } as ToolSession;
		const holding = run(new FakeTab(), hold.code, 5_000, { session: subagentSession, tabName: "webcss" });
		await hold.started;

		const waiter = new FakeTab();
		const err = String(await run(waiter, "return 1;", 60, { tabName: "fonts" }).catch((error: unknown) => error));
		expect(err).toContain('timed out after 60ms before starting on tab "fonts"');
		expect(err).toContain('tab "webcss"');
		expect(err).toContain('agent "WebCssSplit"');
		expect(waiter.contexts).toHaveLength(0);
		hold.release();
		expect((await holding).returnValue).toBe("ok");
	});

	it("passes only the remaining budget to runContext after waiting in the tab.run queue", async () => {
		const hold = holdingCode();
		let now = 1_000_000;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		cleanups.push(() => clock.mockRestore());
		const holding = run(new FakeTab(), hold.code, 5_000, { tabName: "first" });
		await hold.started;

		const waiter = new FakeTab();
		const queued = run(waiter, "return 42;", 2_000, { tabName: "second" });
		await Promise.resolve();
		expect(waiter.contexts).toHaveLength(0);
		now += 600;
		hold.release();
		expect((await queued).returnValue).toBe(42);
		await holding;
		expect(waiter.contexts.map(context => context.timeoutMs)).toEqual([1_400]);
	});

	it("navigates a Tern tab via action 'call' and tab reuse while another tab holds tab.run", async () => {
		let nextBlock = 10;
		let seq = 0;
		const blocks = new Map<unknown, { url: string; events: Array<Record<string, unknown>> }>();
		const daemon = await startFakeDaemon((op): FakeAnswer => {
			const state = blocks.get(op.block);
			switch (op.op) {
				case "open": {
					const id = ++nextBlock;
					blocks.set(id, { url: "about:blank", events: [{ seq: ++seq, type: "loaded", url: "about:blank" }] });
					return { ok: { block: id, url: "about:blank" } };
				}
				case "goto": {
					const url = String(op.url);
					state!.url = url;
					state!.events.push({ seq: ++seq, type: "committed", url }, { seq: ++seq, type: "loaded", url });
					return { ok: {} };
				}
				case "events": {
					const after = typeof op.after === "number" ? op.after : 0;
					return {
						ok: { events: state?.events.filter(event => Number(event.seq) > after) ?? [], next: seq, dropped: 0 },
					};
				}
				case "state":
					return {
						ok: {
							url: state?.url ?? "about:blank",
							title: "",
							loading: false,
							shown: true,
							width: 800,
							height: 600,
						},
					};
				default:
					return { ok: {} };
			}
		});
		const hold = holdingCode();
		const fullSession: ToolSession = {
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
		};
		let holding: Promise<{ returnValue: unknown }> | undefined;
		try {
			const browser = await acquireBrowser(
				{ kind: "tern", socketPath: daemon.socketPath, pane: 3 },
				{ cwd: "/tmp" },
			);
			await acquireTab("e2e-holder", browser, { timeoutMs: 5_000 });
			await acquireTab("e2e-caller", browser, { timeoutMs: 5_000 });
			holding = runInTab("e2e-holder", { code: hold.code, timeoutMs: 5_000, session: fullSession });
			await hold.started;

			// Direct helper calls via the browser prelude navigate without waiting for `e2e-holder`.
			const prelude = createBrowserPrelude(fullSession);
			const invoke = (method: string, args: unknown[]) =>
				prelude.invoke(
					{ action: "call", name: "e2e-caller", chain: [{ method, args }] },
					{ session: fullSession, toolCallId: `e2e-${method}` },
				);
			await invoke("goto", ["http://127.0.0.1:3921/ascii.html"]);
			const urlResult = await invoke("url", []);
			expect(isRecord(urlResult.details) && urlResult.details.value).toBe("http://127.0.0.1:3921/ascii.html");

			// Reusing the tab with a new URL also navigates directly instead of queuing.
			const reused = await acquireTab("e2e-caller", browser, {
				url: "http://127.0.0.1:3921/nerd.html",
				timeoutMs: 5_000,
			});
			expect(reused.tab.info.url).toBe("http://127.0.0.1:3921/nerd.html");
			hold.release();
			expect((await holding).returnValue).toBe("held");
		} finally {
			hold.release();
			await holding?.catch(() => undefined);
			await releaseTab("e2e-holder", { kill: false }).catch(() => undefined);
			await releaseTab("e2e-caller", { kill: false }).catch(() => undefined);
			await daemon.close();
		}
	});
});

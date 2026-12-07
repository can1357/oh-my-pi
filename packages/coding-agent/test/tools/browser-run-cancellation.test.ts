import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { indirectEval } from "../../src/eval/js/shared/indirect-eval";
import { JsRuntime, type RuntimeHooks } from "../../src/eval/js/shared/runtime";
import {
	bindRunFacade,
	isBrowserRunOwnedRejection,
	isBrowserRunRejection,
	markBrowserRunRejection,
	markHandled,
	waitForRun,
	withBrowserPromiseCombinatorTracking,
} from "../../src/tools/run-scope";
import { ToolAbortError } from "../../src/tools/tool-errors";
import { rejectionOf } from "../helpers/rejection";
import { pendingElement } from "../../src/tools/browser/tab-arguments";

const runScopeModuleUrl = new URL("../../src/tools/run-scope.ts", import.meta.url).href;

async function collectUnhandledRejections(action: () => void | Promise<void>): Promise<unknown[]> {
	const reasons: unknown[] = [];
	const onUnhandled = (reason: unknown) => reasons.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await action();
		await Promise.resolve();
		await Promise.resolve();
		vi.advanceTimersByTime(0);
		await Promise.resolve();
		return reasons;
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

function runFixture() {
	const owner = {};
	const controller = new AbortController();
	const failure = new Error("browser failure");
	const ended = postmortem.markExpectedCleanupError(new Error("browser run ended"));
	const reports: unknown[] = [];
	const report = (reason: unknown) => {
		reports.push(reason);
	};
	const bind = <T extends object>(facade: T, onRejection = report) =>
		bindRunFacade(facade, controller.signal, owner, onRejection);
	return {
		owner,
		ended,
		failure,
		signal: controller.signal,
		abort: () => controller.abort(ended),
		bind,
		reports,
		facade: bind({
			async fail() {
				throw failure;
			},
			async ok() {
				return "ok";
			},
		}),
		track: (action: () => Promise<void>, onRejection = report) =>
			withBrowserPromiseCombinatorTracking(owner, onRejection, action),
	};
}

function element(pending: Promise<string>) {
	return {
		// oxlint-disable-next-line unicorn/no-thenable -- models Puppeteer's awaitable element handle
		then: pending.then.bind(pending),
		click: async () => "clicked",
	};
}

function combine(name: "all" | "race" | "any", values: Iterable<unknown>): Promise<unknown> {
	const method: (values: Iterable<unknown>) => Promise<unknown> = Promise[name];
	return method.call(Promise, values);
}

async function subprocess(script: string) {
	const proc = Bun.spawn([process.execPath, "-e", script], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
	const [exit, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exit, stdout, stderr };
}

describe("browser run cancellation", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("returns the same promise while preserving awaited rejection", async () => {
		const reason = new Error("browser run ended");
		const promise = Promise.reject(reason);
		expect(markHandled(promise)).toBe(promise);
		await expect(promise).rejects.toBe(reason);
	});

	it("resolves a run-scoped delay and rejects an invalid wait input", async () => {
		const { signal } = runFixture();
		const wait = waitForRun(25, signal);
		vi.advanceTimersByTime(25);
		await expect(wait).resolves.toBeUndefined();
		await expect(waitForRun("soon" as never, signal)).rejects.toThrow(
			"wait(...) expects milliseconds (number) or a predicate function to poll",
		);
	});

	it.each(["delay", "predicate"])("rejects wait mid-%s when cancelled", async what => {
		vi.useRealTimers();
		const run = runFixture();
		const wait = waitForRun(what === "delay" ? 1000 : () => false, run.signal);
		run.abort();
		await expect(wait).rejects.toThrow("browser run ended");
	});

	it("wait(predicate) polls for the first truthy value and times out with a named error otherwise", async () => {
		vi.useRealTimers();
		const { signal } = runFixture();
		let polls = 0;
		const result = await waitForRun(() => ++polls === 3 && "ready", signal, { interval: 10 });
		expect(result).toBe("ready");
		expect(polls).toBe(3);
		expect(await rejectionOf(waitForRun(() => false, signal, { timeout: 50, interval: 10 }))).toMatchObject({
			message: expect.stringContaining("wait(predicate) timed out after 50ms"),
		});
	});

	it("never emits unhandledRejection for floated work aborted by teardown", async () => {
		const run = runFixture();
		const title = Promise.withResolvers<string>();
		const facade = run.bind({ title: () => title.promise });
		const reasons = await collectUnhandledRejections(() => {
			void waitForRun(1000, run.signal);
			void facade.title();
			run.abort();
			title.resolve("late title");
		});
		expect(reasons).toEqual([]);
	});

	it("scopes browser rejection markers to the owning run and direct reason", () => {
		const owner = {};
		const browserFailure = new Error("browser failed");
		markBrowserRunRejection(browserFailure, owner);

		expect(isBrowserRunRejection(browserFailure, owner)).toBe(true);
		expect(isBrowserRunRejection(browserFailure, {})).toBe(false);
		expect(isBrowserRunRejection(new Error("unrelated", { cause: browserFailure }), owner)).toBe(false);
	});

	it("keeps unrelated worker rejections outside the active browser run", () => {
		const owner = {};
		const workerFailure = new Error("transport failed");
		workerFailure.stack = "Error: transport failed\n    at tab-worker.ts:1:1";
		const evaluatedFailure = new Error("evaluated failure");
		evaluatedFailure.stack = "Error: evaluated failure\n    at browser-run-run-1.js:1:1";

		expect(isBrowserRunOwnedRejection(workerFailure, owner, "browser-run-run-1.js")).toBe(false);
		expect(isBrowserRunOwnedRejection(evaluatedFailure, owner, "browser-run-run-1.js")).toBe(true);
		expect(
			isBrowserRunOwnedRejection(markBrowserRunRejection(workerFailure, owner), owner, "browser-run-run-1.js"),
		).toBe(true);
	});

	it("claims a non-Error rejection, which has no stack to attribute, for the active run", () => {
		// Before: left unclaimed, it ended the tab worker or the host process.
		expect(isBrowserRunOwnedRejection({ message: "m" }, {}, "browser-run-run-1.js")).toBe(true);
	});

	it("keeps a later cause-wrapped rejection on the fatal path", async () => {
		vi.useRealTimers();
		const { exit, stderr } = await subprocess(`
			import { postmortem } from "@oh-my-pi/pi-utils";
			import { markBrowserRunRejection } from ${JSON.stringify(runScopeModuleUrl)};
			postmortem.installProcessHandlers();
			const browserFailure = new Error("browser failure");
			markBrowserRunRejection(browserFailure, {});
			Promise.reject(new Error("unrelated fatal", { cause: browserFailure }));
		`);
		expect(exit).toBe(1);
		expect(stderr).toContain("[Unhandled Rejection] Error: unrelated fatal");
	});

	it.each(["native", "async facade", "combinator"])(
		"keeps the browser rejection marker through %s await",
		async kind => {
			vi.useRealTimers();
			const run = runFixture();
			const plain = run.bind({ fail: () => Promise.reject(run.failure) });
			const check = async () => {
				const job =
					kind === "combinator"
						? Promise.all([plain.fail()]) // oxlint-disable-line unicorn/no-single-promise-in-promise-methods -- exercises tracked Promise.all
						: kind === "async facade"
							? run.facade.fail()
							: plain.fail();
				const reason = await rejectionOf(job);
				expect(reason).toBe(run.failure);
				expect(isBrowserRunRejection(reason, run.owner)).toBe(true);
			};
			if (kind === "native") await check();
			else await run.track(check);
			await Bun.sleep(0);
			expect(run.reports).toEqual([]);
		},
	);

	it("keeps awaitable handle methods and cancels a pending await on teardown", async () => {
		const run = runFixture();
		const delayed = Promise.withResolvers<string>();
		const facade = run.bind({ ref: () => element(delayed.promise) });
		expect(await facade.ref().click()).toBe("clicked");
		const received: unknown[] = [];
		const pending = facade.ref().then(value => received.push(value));
		run.abort();
		delayed.resolve("element");
		await expect(pending).rejects.toThrow();
		expect(received).toEqual([]);
	});

	it("keeps a pending tab.id(n) element's methods on the run's tab (issue #22073)", async () => {
		const run = runFixture();
		const button = { click: async () => "clicked" };
		const tab = run.bind({ id: (_n: number) => pendingElement(Promise.resolve(button)) });
		expect(await tab.id(1).click()).toBe("clicked");
		expect(await tab.id(1)).toBe(button);
	});

	it("keeps native promises recognizable without exposing a frozen browser constructor to a sibling", async () => {
		const release = Promise.withResolvers<void>();
		const work = (async () => "complete")();
		const browserRun = runFixture().track(async () => {
			class BrowserSubclass<T> extends Promise<T> {}
			Object.freeze(Promise);
			expect(work instanceof Promise).toBe(true);
			expect(work instanceof BrowserSubclass).toBe(false);
			await release.promise;
		});
		try {
			expect(Object.isFrozen(Promise)).toBe(false);
			expect(Promise.resolve(work)).toBe(work);
		} finally {
			release.resolve();
			await browserRun;
		}
	});

	it("gives an object that inherits from the global its own Promise during a browser run", async () => {
		const NativePromise = Promise;
		class LocalPromise<T> extends NativePromise<T> {}
		const release = Promise.withResolvers<void>();
		let insideRun: object = {};
		const browserRun = runFixture().track(async () => {
			const own = Promise;
			insideRun = Object.assign(Object.create(globalThis), { Promise: LocalPromise });
			expect(Promise).toBe(own);
			await release.promise;
		});
		try {
			const outsideRun = Object.assign(Object.create(globalThis), { Promise: LocalPromise });
			expect(Promise).toBe(NativePromise);
			for (const local of [insideRun, outsideRun]) {
				expect(Object.getOwnPropertyDescriptor(local, "Promise")?.value).toBe(LocalPromise);
			}
		} finally {
			release.resolve();
			await browserRun;
		}
		expect(Promise).toBe(NativePromise);
	});

	it("keeps a second browser run on its own Promise while an earlier run that froze and replaced its own is open", async () => {
		vi.useRealTimers();
		const NativePromise = Promise;
		const first = runFixture();
		const second = runFixture();
		const firstConstructors = Promise.withResolvers<PromiseConstructor[]>();
		const releaseFirst = Promise.withResolvers<void>();
		const firstRun = first.track(async () => {
			const own = Promise;
			Object.freeze(Promise);
			// Guest cells run through indirect eval, where a bare assignment reaches the global's setter.
			indirectEval("Promise = class Replaced extends Promise {}");
			firstConstructors.resolve([own, Promise]);
			await releaseFirst.promise;
		});
		const reported = Promise.withResolvers<unknown>();
		const facade = second.bind({ fail: () => Promise.reject(second.failure) }, reported.resolve);
		try {
			const [firstOwn, firstReplaced] = await firstConstructors.promise;
			expect(firstReplaced).not.toBe(firstOwn);
			await second.track(async () => {
				expect([firstOwn, firstReplaced, NativePromise]).not.toContain(Promise);
				expect(Object.isFrozen(Promise)).toBe(false);
				// oxlint-disable-next-line unicorn/no-single-promise-in-promise-methods -- the run's own Promise.all is under test
				void Promise.all([facade.fail()]).catch(reason => {
					throw reason;
				});
				expect(await reported.promise).toBe(second.failure);
			}, reported.resolve);
		} finally {
			releaseFirst.resolve();
			await firstRun;
		}
		expect(first.reports).toEqual([]);
		expect(Promise).toBe(NativePromise);
		expect(Object.isFrozen(Promise)).toBe(false);
	});

	it.each(["all", "race", "allSettled", "any"] as const)(
		"reports browser errors rethrown through Promise.%s",
		async name => {
			vi.useRealTimers();
			const tracked = Promise.withResolvers<unknown>();
			const run = runFixture();
			const facade = run.bind({ fail: () => Promise.reject(run.failure) }, tracked.resolve);
			const original = Promise[name];
			await run.track(async () => {
				const failed = [facade.fail()];
				const combined =
					name === "allSettled"
						? Promise.allSettled(failed).then(([outcome]) => {
								if (outcome?.status === "rejected") throw outcome.reason;
							})
						: combine(name, failed);
				void combined.catch(reason => {
					throw reason;
				});
				const reason = await tracked.promise;
				if (name === "any") {
					expect(reason).toBeInstanceOf(AggregateError);
					expect((reason as AggregateError).errors).toEqual([run.failure]);
				} else expect(reason).toBe(run.failure);
			}, tracked.resolve);
			expect(Promise[name]).toBe(original);
		},
	);

	it.each(["all", "race"] as const)("reports a user rethrow from Promise.%s over an awaitable handle", async name => {
		vi.useRealTimers();
		const run = runFixture();
		const failure = new Error("continuation failure");
		const reported = Promise.withResolvers<unknown>();
		const facade = run.bind({ ref: () => element(Promise.resolve("element")) }, reported.resolve);
		await run.track(async () => {
			void combine(name, [facade.ref()]).then(() => {
				throw failure;
			});
			expect(await reported.promise).toBe(failure);
		}, reported.resolve);
	});

	it("keeps a real worker alive through floated browser and continuation rejections", async () => {
		vi.useRealTimers();
		using directory = TempDir.createSync("@omp-browser-rejections-");
		const worker = directory.join("worker.ts");
		await Bun.write(
			worker,
			`
			import { bindRunFacade, installBrowserWorkerRejectionGuard } from ${JSON.stringify(runScopeModuleUrl)};
			const failures = [];
			installBrowserWorkerRejectionGuard(reason => {
				failures.push(reason.message);
				if (failures.length === 2) postMessage(failures.sort());
				return true;
			});
			const facade = bindRunFacade({
				async fail() { throw new Error("browser timeout"); },
				async title() { return "ready"; },
			}, new AbortController().signal, {});
			void (async () => { await facade.fail(); })();
			void facade.title().then(() => { throw new Error("continuation failed"); });
		`,
		);
		const { exit, stdout, stderr } = await subprocess(`
			const worker = new Worker(${JSON.stringify(worker)}, { type: "module" });
			const done = Promise.withResolvers();
			worker.onmessage = event => done.resolve(event.data);
			worker.onerror = event => done.reject(new Error(event.message));
			try {
				const failures = await Promise.race([done.promise, Bun.sleep(1000).then(() => { throw new Error("worker timed out"); })]);
				console.log(JSON.stringify(failures));
			} finally { await worker.terminate(); }
		`);
		expect(exit, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual(["browser timeout", "continuation failed"]);
	});

	it("keeps an awaited continuation's error distinct from a browser rejection", async () => {
		const run = runFixture();
		const failure = new Error("continuation failed");
		const root = run.facade.ok();
		expect(Object.getPrototypeOf(root)).toBe(Promise.prototype);
		await expect(
			root.then(() => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(isBrowserRunRejection(failure, run.owner)).toBe(false);
		expect(run.reports).toEqual([]);
	});

	it("reports unhandled errors from then, catch, and finally continuations, including browser rethrows", async () => {
		vi.useRealTimers();
		const run = runFixture();
		const failures = ["catch", "finally", "then"].map(kind => new Error(`${kind} failed`));
		const done = Promise.withResolvers<void>();
		const facade = run.bind(
			{
				async ok() {
					return "ok";
				},
				async fail() {
					throw run.failure;
				},
			},
			reason => {
				run.reports.push(reason);
				if (run.reports.length === 4) done.resolve();
			},
		);
		void facade.ok().then(() => {
			throw failures[2];
		});
		void facade.fail().catch(() => {
			throw failures[0];
		});
		void facade.ok().finally(() => {
			throw failures[1];
		});
		void facade.fail().catch(reason => {
			throw reason;
		});
		await done.promise;
		expect(isBrowserRunRejection(run.failure, run.owner)).toBe(true);
		expect(new Set(run.reports)).toEqual(new Set([...failures, run.failure]));
	});

	it("rejects an awaited facade call even if it settles successfully after cancellation", async () => {
		const run = runFixture();
		const title = Promise.withResolvers<string>();
		const pending = run.bind({ title: () => title.promise }).title();
		run.abort();
		title.resolve("late title");
		await expect(pending).rejects.toBeInstanceOf(ToolAbortError);
	});

	it("aborts run-scoped wait() before a stale continuation can mutate the tab", async () => {
		const runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId: "browser-run-cancellation-test" });
		const timeoutSignal = AbortSignal.timeout(20);
		const runAc = new AbortController();
		const signal = AbortSignal.any([timeoutSignal, runAc.signal]);
		const state: { lateNavigation?: string; displays: string[] } = { displays: [] };
		const { promise: cancelRejection, reject } = Promise.withResolvers<never>();
		const hooks: RuntimeHooks = {
			onText: chunk => state.displays.push(chunk),
			onDisplay: output => state.displays.push(JSON.stringify(output)),
			callTool: async () => undefined,
		};
		timeoutSignal.addEventListener("abort", () => reject(new Error("Browser code execution timed out after 20ms")), {
			once: true,
		});
		runtime.setRunScope({
			wait: (ms: number): Promise<unknown> => waitForRun(ms, signal),
			tab: bindRunFacade(
				{
					goto: async (url: string): Promise<void> => {
						state.lateNavigation = url;
					},
				},
				signal,
			),
		});

		const run = Promise.race([
			runtime.run(
				'try { await wait(60); } catch {} await tab.goto("https://late.example"); print("late print");',
				"browser-run-cancellation-test.js",
				hooks,
			),
			cancelRejection,
		]);
		vi.advanceTimersByTime(20);
		await expect(run).rejects.toThrow("Browser code execution timed out after 20ms");
		runAc.abort(new Error("Browser run ended"));
		vi.advanceTimersByTime(100);
		await Promise.resolve();
		await Promise.resolve();

		expect(state.lateNavigation).toBeUndefined();
		expect(state.displays).toEqual([]);
	});
});

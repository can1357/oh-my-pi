import { afterAll, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { EvalPreludeCallInfo, EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";

const STALL_ERROR =
	'tab.waitForDownload() on tab "main" got no answer within its 200ms budget plus 100ms for cleanup, so omp stopped waiting and cancelled it';

interface HungBrowser {
	session: ToolSession;
	/** Resolves with the call's signal once the host call has started. */
	started: Promise<AbortSignal | undefined>;
}

/**
 * A session whose browser prelude never answers and ignores its abort, as a call stuck on a relay that never reports
 * the download. `bound` replaces the budget the real prelude gives each call, keeping its name for the call; `notice`
 * is printed into the calling cell before the call stalls, as the browser prints what a tab raised mid-call.
 */
function hungBrowser(bound: Omit<EvalPreludeCallInfo, "call"> = {}, notice?: string): HungBrowser {
	const started = Promise.withResolvers<AbortSignal | undefined>();
	let definitions: readonly EvalPreludeDefinition[] = [];
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.relay": false,
			"browser.tern": false,
		}),
		getEvalPreludes: () => definitions,
	};
	const real = createBrowserPrelude(session);
	definitions = [
		{
			...real,
			invoke: (_parameters, context) => {
				if (notice !== undefined) context.print?.(notice);
				started.resolve(context.signal);
				return new Promise(() => {});
			},
			describeCall: (parameters, cellTimeoutMs) => ({
				call: real.describeCall?.(parameters, cellTimeoutMs).call ?? "browser call",
				...bound,
			}),
		},
	];
	return { session, started: started.promise };
}

const runJs = (session: ToolSession, sessionId: string, code: string, signal?: AbortSignal) =>
	executeJs(code, {
		cwd: process.cwd(),
		sessionId,
		session,
		timeoutMs: 30_000,
		signal,
	});

afterAll(async () => {
	await Promise.all([disposeAllVmContexts(), disposeAllKernelSessions()]);
});

describe("a JS cell whose browser call never settles", () => {
	it("fails the call inside the cell with a named error before the cell deadline and keeps the cell's globals", async () => {
		const { session, started } = hungBrowser({ budgetMs: 200, cleanupMs: 100 });
		const sessionId = `hung-host-call-${crypto.randomUUID()}`;
		const first = await runJs(
			session,
			sessionId,
			'globalThis.kept = 41; try { await browser.tab("main").waitForDownload(); } catch (error) { print("caught:", error.message); }',
		);
		expect(first.exitCode).toBe(0);
		expect(first.output).toContain(`caught: ${STALL_ERROR}`);
		expect((await started)?.aborted).toBe(true);

		const second = await runJs(session, sessionId, "print(kept + 1);");
		expect(second.output).not.toContain("restarted");
		expect(second.output.trim()).toBe("42");
	});

	it("shows what the host printed during the call ahead of the call's failure", async () => {
		const notice = 'the page opened a dialog: "Session expires soon"\n';
		const { session } = hungBrowser({ budgetMs: 200, cleanupMs: 100 }, notice);
		const result = await runJs(
			session,
			`hung-host-call-${crypto.randomUUID()}`,
			'try { await browser.tab("main").waitForDownload(); } catch (error) { print("caught:", error.message); }',
		);
		const shown = result.output.indexOf(notice);
		expect(shown).toBeGreaterThanOrEqual(0);
		expect(result.output.indexOf(`caught: ${STALL_ERROR}`)).toBeGreaterThan(shown);
	});

	it("keeps the cell's globals when it is interrupted while only waiting on that call", async () => {
		const { session, started } = hungBrowser();
		const sessionId = `hung-host-call-${crypto.randomUUID()}`;
		const controller = new AbortController();
		const run = runJs(
			session,
			sessionId,
			'globalThis.kept = 7; print("before"); await browser.tab("main").waitForDownload();',
			controller.signal,
		);
		await started;
		controller.abort();
		const interrupted = await run;
		expect(interrupted.cancelled).toBe(true);
		expect(interrupted.output).toContain("before");
		expect(interrupted.output).toContain(
			'[interrupted while tab.waitForDownload() on tab "main" ran; JS state kept]',
		);

		const next = await runJs(session, sessionId, "print(kept * 6);");
		expect(next.output.trim()).toBe("42");
	});

	it("kills the worker and says so when the interrupted cell carries on instead of unwinding", async () => {
		const { session, started } = hungBrowser();
		const sessionId = `hung-host-call-${crypto.randomUUID()}`;
		const controller = new AbortController();
		const run = runJs(
			session,
			sessionId,
			'globalThis.gone = 1; try { await browser.tab("main").waitForDownload(); } catch {} for (;;) {}',
			controller.signal,
		);
		await started;
		controller.abort();
		const interrupted = await run;
		expect(interrupted.cancelled).toBe(true);
		expect(interrupted.output).toContain(
			'[interrupted while tab.waitForDownload() on tab "main" ran; JS worker killed, state gone]',
		);

		const next = await runJs(session, sessionId, "print(typeof gone);");
		expect(next.output).toContain("[JS worker restarted; earlier state gone]");
		expect(next.output).toContain("undefined");
	});
});

describe("a Python cell whose browser call never settles", () => {
	it("raises a named error the cell can catch", async () => {
		const { session } = hungBrowser({ budgetMs: 200, cleanupMs: 100 });
		const result = await executePython(
			[
				"try:",
				'    await browser.tab("main").waitForDownload()',
				"except Exception as error:",
				'    print("caught:", error)',
			].join("\n"),
			{
				cwd: process.cwd(),
				sessionId: `hung-host-call-py-${crypto.randomUUID()}`,
				toolSession: session,
				kernelMode: "per-call",
				timeoutMs: 30_000,
			},
		);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain(STALL_ERROR);
	});

	it("shows what the host printed during the call ahead of the call's failure", async () => {
		const notice = 'the page opened a dialog: "Session expires soon"\n';
		const { session } = hungBrowser({ budgetMs: 200, cleanupMs: 100 }, notice);
		const result = await executePython(
			[
				"try:",
				'    await browser.tab("main").waitForDownload()',
				"except Exception as error:",
				'    print("caught:", error)',
			].join("\n"),
			{
				cwd: process.cwd(),
				sessionId: `hung-host-call-py-${crypto.randomUUID()}`,
				toolSession: session,
				kernelMode: "per-call",
				timeoutMs: 30_000,
			},
		);
		const shown = result.output.indexOf(notice);
		expect(shown).toBeGreaterThanOrEqual(0);
		expect(result.output.indexOf(STALL_ERROR)).toBeGreaterThan(shown);
	});
});

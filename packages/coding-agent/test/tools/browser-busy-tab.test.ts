import { afterEach, expect, it } from "bun:test";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTabsMapForTest,
	type PendingRun,
	releaseTab,
	runInTab,
	type TabSession,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "./tern-fake-daemon";
import { toolSession } from "../helpers/ucodingagen7";

const TAB = "shared-busy";
const TERN_TAB = "tern-redirected";
let daemon: FakeDaemon | undefined;

function sessionOf(owner: string): ToolSession {
	return toolSession("/tmp/omp-busy-tab", { getEvalKernelOwnerId: () => owner });
}

/** A live tab with one call of `owner` in flight. */
function busyTab(owner: string): TabSession {
	const pending = new Map<string, PendingRun>([["run-1", { session: sessionOf(owner) } as unknown as PendingRun]]);
	return { name: TAB, state: "alive", backend: "worker", info: {}, pending } as unknown as TabSession;
}

afterEach(async () => {
	getTabsMapForTest().delete(TAB);
	await releaseTab(TERN_TAB, { kill: false }).catch(() => undefined);
	await daemon?.close();
	daemon = undefined;
});

/** A fake Tern window and the id of the first page-world evaluation it left unanswered. */
interface RedirectingWindow {
	fake: FakeDaemon;
	evaluation: Promise<number>;
}

/** A navigation replaces the document while its evaluation is still pending. */
async function startRedirectingWindow(): Promise<RedirectingWindow> {
	let seq = 0;
	let redirected = false;
	const evaluation = Promise.withResolvers<number>();
	const fake = await startFakeDaemon((op, id): FakeAnswer => {
		switch (op.op) {
			case "open":
				return { ok: { block: 9, url: "about:blank" } };
			case "events": {
				const events: object[] = op.after === 0 ? [{ seq: ++seq, type: "loaded", url: "about:blank" }] : [];
				if (redirected && seq === 1) {
					events.push({ seq: ++seq, type: "committed", url: "https://app.test/login" });
				}
				return { ok: { events, next: seq, dropped: 0 } };
			}
			case "state":
				return {
					ok: {
						url: redirected ? "https://app.test/login" : "about:blank",
						title: "",
						loading: false,
						shown: true,
						width: 800,
						height: 600,
					},
				};
			case "eval":
				// omp's own evaluations (the kit's `frames`, script installers) answer; the call's never does.
				if (typeof op.function !== "string" || !op.function.includes("document.title")) {
					return { ok: { value: { value: [] } } };
				}
				redirected = true;
				evaluation.resolve(id);
				return null;
			default:
				return { ok: {} };
		}
	});
	daemon = fake;
	return { fake, evaluation: evaluation.promise };
}

async function openRedirectingTab(): Promise<RedirectingWindow> {
	const opened = await startRedirectingWindow();
	const browser = await acquireBrowser({ kind: "tern", socketPath: opened.fake.socketPath, pane: 3 }, { cwd: "/tmp" });
	await acquireTab(TERN_TAB, browser, { timeoutMs: 5_000 });
	return opened;
}

it.each([
	["parent", /Await each call before starting the next/],
	["subagent", /another agent is driving it/],
] as const)("shows %s how to resolve a busy tab", async (owner, message) => {
	getTabsMapForTest().set(TAB, busyTab("parent"));
	const call = runInTab(TAB, { code: "", timeoutMs: 1_000, session: sessionOf(owner) });
	await expect(call).rejects.toThrow(message);
	if (owner !== "parent") await expect(call).rejects.not.toThrow(/Promise\.all/);
});

it.each(["timeout", "abort"] as const)(
	"accepts the next call after a navigation strands an evaluation (%s)",
	async mode => {
		const { fake, evaluation } = await openRedirectingTab();
		const session = toolSession("/tmp");
		const cancel = new AbortController();
		const call = runInTab(TERN_TAB, {
			code: "return await tab.evaluate(() => document.title);",
			timeoutMs: mode === "timeout" ? 1_500 : 60_000,
			signal: cancel.signal,
			session,
		});
		const id = await evaluation;
		if (mode === "abort") cancel.abort();
		await expect(call).rejects.toThrow();
		if (mode === "timeout") {
			fake.answer(id, {
				error: { kind: "failed", message: "eval: the page navigated away before the function returned" },
			});
		}
		expect(getTabsMapForTest().get(TERN_TAB)?.pending.size).toBe(0);
		const next = await runInTab(TERN_TAB, { code: "return 1;", timeoutMs: 5_000, session });
		expect(next.returnValue).toBe(1);
	},
);

import { expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBun } from "./helpers/Ucodingagen30";

it("surfaces cleanup assertions without leaking sessions, directories or mocks to the next test", async () => {
	using dir = TempDir.createSync("omp-session-harness-cleanup-");
	const probe = dir.join("cleanup.test.ts");
	const harness = path.join(import.meta.dir, "helpers/agent-session-9.ts");
	const clock = path.join(import.meta.dir, "helpers/mock-scheduler-clock.ts");
	await Bun.write(
		probe,
		`
import { afterEach, expect, it, vi } from "bun:test";
import { existsSync } from "node:fs";
import { type CreatedSession, useSessionHarness } from ${JSON.stringify(harness)};
import { mockSchedulerWaitWithClock } from ${JSON.stringify(clock)};

const harness = useSessionHarness();
afterEach(() => vi.restoreAllMocks());
const cleaned: string[] = [];
let first: CreatedSession;
let firstDir: string;

it("surfaces the invariant and asynchronous cleanup failures", () => {
	first = harness.create();
	firstDir = harness.dir.path();
	first.session.addDisposer(() => cleaned.push("session"));
	harness.defer(() => cleaned.push("oldest"));
	harness.defer(async () => {
		await Promise.resolve();
		cleaned.push("async");
		throw new Error("asynchronous cleanup failure");
	});
	harness.defer(() => {
		cleaned.push("invariant");
		expect("open", "invariant cleanup failure").toBe("closed");
	});
	mockSchedulerWaitWithClock();
});

it("keeps the later test isolated", async () => {
	expect(cleaned).toEqual(["invariant", "async", "oldest", "session"]);
	expect(first.session.isDisposed).toBe(true);
	expect(existsSync(firstDir)).toBe(false);
	expect("mock" in performance.now).toBe(false);
	mockSchedulerWaitWithClock();
	expect(Number.isFinite(performance.now())).toBe(true);
	const next = harness.create();
	await next.session.prompt("Reply after the failed cleanup");
	expect(next.mock.calls).toHaveLength(1);
});
`,
	);
	const { exitCode, stdout, stderr } = await runBun(["test", probe], path.resolve(import.meta.dir, ".."));
	const output = `${stdout}\n${stderr}`;
	expect(exitCode, output).toBe(1);
	expect(output).toContain("error: invariant cleanup failure");
	expect(output).toContain("error: asynchronous cleanup failure");
	expect(output).toContain("1 pass");
	expect(output).toContain("1 fail");
	expect(output).not.toContain("RangeError");
}, 20_000);

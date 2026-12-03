import { afterEach, describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import type { ToolSession } from "../../src/tools";

// A cell's completion is the cell's own code settling, never the worker's event
// loop draining. An open database/socket/interval handle keeps the subprocess
// alive after the cell returned; if settlement waited on that, the cell would
// burn the whole idle timeout (ZYS-13133: a `Bun.SQL` pool reported "Command
// timed out after 60 seconds" with its output already captured).

afterEach(async () => {
	await disposeAllVmContexts();
});

function toolSession(cwd: string): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getToolByName: () => undefined,
	};
}

async function runCell(code: string, options: { sessionId?: string; timeoutMs?: number } = {}) {
	using dir = TempDir.createSync("@omp-js-open-handle-");
	const started = Date.now();
	const result = await executeJs(code, {
		cwd: dir.path(),
		sessionId: options.sessionId ?? `js-open-handle:${crypto.randomUUID()}`,
		session: toolSession(dir.path()),
		timeoutMs: options.timeoutMs ?? 10_000,
	});
	return { result, elapsedMs: Date.now() - started };
}

describe("JS eval cell settlement", () => {
	it("returns with its output while a Bun.SQL pool is still open", async () => {
		const { result, elapsedMs } = await runCell(
			[
				'const sql = new Bun.SQL("sqlite::memory:");',
				"const rows = await sql`select 1 as one`;",
				'console.log("one=" + rows[0].one);',
				// Deliberately no sql.end(): the pool stays open past the cell.
			].join("\n"),
		);

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("one=1");
		expect(elapsedMs).toBeLessThan(5_000);
	}, 20_000);

	it("returns promptly when an interval handle outlives the cell", async () => {
		const { result, elapsedMs } = await runCell('setInterval(() => {}, 1_000);\nconsole.log("scheduled");');

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("scheduled");
		expect(elapsedMs).toBeLessThan(5_000);
	}, 20_000);

	it("still times out and says so when the cell hangs inside an await", async () => {
		const { result } = await runCell("await new Promise(() => {});", { timeoutMs: 1_000 });

		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
		expect(result.output).toContain("Command timed out");
		expect(result.output).toContain("force-killed");
	}, 20_000);

	it("leaves pure computation unchanged", async () => {
		const { result } = await runCell('console.log("plain " + (1 + 1));');

		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("plain 2");
	}, 20_000);
});

/**
 * An exit waits for a gateway list request still in progress, so its answer reaches the cache, but at most 5 s:
 * without the cap, a list request that never answers holds the exit until postmortem's 10 s cleanup deadline.
 *
 * The child process (`gateway-exit-wait-child.ts`) quits through `postmortem.quit`, as a print run ends, while its
 * gateway list request hangs. What the row exercises: the real registry's gateway pass and its exit wait, and the
 * real postmortem pass and deadline, with another exit callback that must still run.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Snowflake } from "@oh-my-pi/pi-utils";

const CHILD = path.join(import.meta.dir, "gateway-exit-wait-child.ts");
const GW = "https://gateway.example/v1";

describe("gateway list exit wait", () => {
	test("an exit while the gateway list request hangs waits for it, within the 5 s cap, and still runs the other exit callbacks", async () => {
		const dir = path.join(os.tmpdir(), `gateway-exit-wait-${Snowflake.next()}`);
		fs.mkdirSync(path.join(dir, "agent"), { recursive: true });
		try {
			const child = Bun.spawn([process.execPath, CHILD, JSON.stringify({ dir })], {
				cwd: dir,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: path.join(dir, "agent") },
				signal: AbortSignal.timeout(60_000),
			});
			const [exitCode, stderr] = await Promise.all([
				child.exited,
				new Response(child.stderr).text(),
				new Response(child.stdout).text(),
			]);
			const exitedAt = Date.now();
			const quitFile = path.join(dir, "quit.json");
			if (!fs.existsSync(quitFile)) throw new Error(`the child ended before it quit: ${stderr}`);
			// Both files are this row's own child's records.
			const quit: { quitAt: number; requests: string[] } = JSON.parse(fs.readFileSync(quitFile, "utf8"));
			const releasedFile = path.join(dir, "released.json");
			const released: { releasedAt: number } | undefined = fs.existsSync(releasedFile)
				? JSON.parse(fs.readFileSync(releasedFile, "utf8"))
				: undefined;
			const exitedAfterMs = exitedAt - quit.quitAt;
			expect({
				exitCode,
				// The gateway pass was in flight when the process quit: the exit had a request to wait for.
				listing: quit.requests.includes(`${GW}/models`),
				released: released !== undefined,
				// The exit waited on that request (without the wait the process ends at once)...
				waited: exitedAfterMs >= 4_500,
				// ...for at most its 5 s cap, well before the 10 s cleanup deadline.
				withinCap: exitedAfterMs < 8_000,
			}).toEqual({ exitCode: 0, listing: true, released: true, waited: true, withinCap: true });
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

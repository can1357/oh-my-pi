import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { Process } from "@oh-my-pi/pi-natives";
import { type ChildProcess, spawn } from "@oh-my-pi/pi-utils/ptree";

afterEach(() => {
	vi.restoreAllMocks();
});

const notAProcess = () => new Error("Value is not an instance of class `Process`");
const throwingLookup = (): Process => {
	throw notAProcess();
};

/** Spawns `script` and waits for its "ready" line (handlers installed, or the subreaper launched the command). */
async function spawnReady(script: string, subreaper = false): Promise<ChildProcess> {
	const child = spawn([process.execPath, "-e", script], { subreaper });
	const reader = child.stdout.getReader();
	await reader.read();
	reader.releaseLock();
	return child;
}

// A kill that never signals the child leaves `exited` pending until the test times out.
describe("ptree kill without a usable native process handle", () => {
	it.skipIf(process.platform === "win32").each([
		["the handle lookup throws", throwingLookup],
		[
			"native termination rejects",
			() => ({ terminate: () => Promise.reject(new Error("terminate failed")) }) as unknown as Process,
		],
	])("still ends a SIGTERM-ignoring child when %s", async (_name, fromPid) => {
		// Ignores SIGTERM, so only an escalation to SIGKILL ends it.
		const child = await spawnReady(
			'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
		);
		spyOn(Process, "fromPid").mockImplementation(fromPid);
		child.kill(undefined, 50);
		await child.exited;
		expect(child.proc.signalCode).toBe("SIGKILL");
	});
});

describe.skipIf(process.platform !== "linux")("ptree subreaper kill without a usable native process handle", () => {
	// Exits on its own, so a command the fallback cannot reach ends without a leak.
	const SHORT_CHILD = 'console.log("ready"); setTimeout(() => {}, 2000);';

	it.each([
		["the handle lookup throws", throwingLookup],
		[
			"the handle cannot list its children",
			() =>
				({
					children: () => {
						throw notAProcess();
					},
				}) as unknown as Process,
		],
	])("signals the subreaper directly when %s", async (_name, fromPid) => {
		for (const [stop, signalCode] of [
			[(child: ChildProcess) => child.kill(undefined, 50), "SIGTERM"],
			[(child: ChildProcess) => child.kill(undefined, -1), "SIGKILL"],
			[(child: ChildProcess) => child[Symbol.dispose](), "SIGTERM"],
		] as const) {
			const child = await spawnReady(SHORT_CHILD, true);
			const lookup = spyOn(Process, "fromPid").mockImplementation(fromPid);
			// The stop must neither throw nor report success without signalling.
			stop(child);
			await child.exited.catch(() => {});
			lookup.mockRestore();
			expect(child.proc.signalCode).toBe(signalCode);
		}
	});

	it("never leaves the subreaper or its command stopped when the stop fails while they are frozen", async () => {
		// The first children() read reports nothing, so the stop freezes the tree and reads again; that read throws.
		// The resume must still run, so the fallback's SIGTERM ends the subreaper (a stopped one would only die at the
		// SIGKILL) and the command is not left stopped for ever. The fallback's group signal can end the command itself
		// on a hard kill, so the resume is also checked directly: it is the SIGCONT the stop sends on its way out.
		for (const [gracefulMs, signalCode] of [
			[50, "SIGTERM"],
			[-1, "SIGKILL"],
		] as const) {
			const child = await spawnReady(SHORT_CHILD, true);
			const root = Process.fromPid(child.pid);
			const command = root?.children()[0];
			if (!root || !command) throw new Error("failed to capture the subreaper process tree");
			try {
				let reads = 0;
				const sent: number[] = [];
				const failingSecondRead = {
					children: (): Process[] => {
						if (++reads === 1) return [];
						throw notAProcess();
					},
					killTree: (signal?: number) => {
						if (signal !== undefined) sent.push(signal);
						return root.killTree(signal);
					},
				} as unknown as Process;
				const lookup = spyOn(Process, "fromPid").mockImplementation(pid =>
					pid === child.pid ? failingSecondRead : null,
				);
				child.kill(undefined, gracefulMs);
				await child.exited.catch(() => {});
				lookup.mockRestore();
				expect(reads).toBe(2);
				expect(sent, "the stop must resume the frozen tree").toContain(os.constants.signals.SIGCONT);
				expect(child.proc.signalCode).toBe(signalCode);
				// procfs reports size 0, so read it with readFile rather than a sized Bun.file read.
				// The fallback signals the group the subreaper leads, which can end the command
				// itself; a command that is gone is not left stopped.
				const state = await fs.readFile(`/proc/${command.pid}/stat`, "utf8").then(
					stat => stat.split(") ")[1]?.[0],
					(error: NodeJS.ErrnoException) => {
						// Only a process that no longer exists is gone; any other read error is a failure.
						if (error.code === "ENOENT" || error.code === "ESRCH") return "gone";
						throw error;
					},
				);
				expect(state, `command ${command.pid} left stopped`).not.toBe("T");
			} finally {
				command.killTree(9);
			}
		}
	});
});

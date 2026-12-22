import { expect, it } from "bun:test";
import {
	killLeftoverProcesses,
	type LeftoverProcess,
	ownedTagged,
} from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { processInfo, type TaggedProcess } from "@oh-my-pi/pi-natives";

function proc(pid: number, startedAt: number, envValue?: string): TaggedProcess {
	return { pid, ppid: 1, sid: pid, startedAt, command: `cmd ${pid}`, ignoresHangup: false, stopped: false, envValue };
}

it("keeps its own jobs and adopts orphaned ones, but skips live owners and invalid tags", async () => {
	const own = proc(10, 1000, `s1@${process.pid}`);
	const foreign = proc(11, 1000, "s1@4242");
	const orphan = proc(12, 1000, "s1@5151");
	const reused = proc(13, 1000, "s1@6161");
	const other = proc(14, 1000, `s2@${process.pid}`);
	const legacy = proc(15, 1000, "s1");
	const malformed = proc(16, 1000, "s1@abc");
	const owners = [proc(4242, 500), proc(6161, 2000)];
	expect(
		await ownedTagged("s1", [own, foreign, orphan, reused, other, legacy, malformed], async () => owners),
	).toEqual([own, orphan, reused]);
});

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
	"spares a reused leftover PID but kills the matching process",
	async () => {
		const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
		try {
			const [live] = processInfo([child.pid]);
			const root = { ...live, kind: "&" } satisfies LeftoverProcess;
			expect(killLeftoverProcesses([{ ...root, startedAt: live.startedAt - 1 }])).toBe(0);
			expect(killLeftoverProcesses([root])).toBe(1);
			await child.exited;
			expect(child.signalCode).toBe("SIGKILL");
		} finally {
			child.stdin.end();
			await child.exited;
		}
	},
);

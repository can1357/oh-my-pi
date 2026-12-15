import { expect, it } from "bun:test";
import { ownedTagged } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import type { TaggedProcess } from "@oh-my-pi/pi-natives";

function proc(pid: number, startedAt: number, envValue?: string): TaggedProcess {
	return { pid, ppid: 1, sid: pid, startedAt, command: `cmd ${pid}`, ignoresHangup: false, stopped: false, envValue };
}

it("keeps its own jobs and adopts orphaned ones, but skips live owners and invalid tags", () => {
	const own = proc(10, 1000, `s1@${process.pid}`);
	const foreign = proc(11, 1000, "s1@4242");
	const orphan = proc(12, 1000, "s1@5151");
	const reused = proc(13, 1000, "s1@6161");
	const other = proc(14, 1000, `s2@${process.pid}`);
	const legacy = proc(15, 1000, "s1");
	const malformed = proc(16, 1000, "s1@abc");
	// A service's processes: the owner is the pid before the service id.
	const ownService = proc(17, 1000, `s1@${process.pid}/h:svc`);
	const foreignService = proc(18, 1000, "s1@4242/h:svc");
	const owners = [proc(4242, 500), proc(6161, 2000)];
	const tagged = [own, foreign, orphan, reused, other, legacy, malformed, ownService, foreignService];
	expect(ownedTagged("s1", tagged, () => owners)).toEqual([own, orphan, reused, ownService]);
});

import { afterEach, describe, expect, it, vi } from "bun:test";
import { bashSessionTag, listLeftoverProcesses, ownedTagged } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import * as natives from "@oh-my-pi/pi-natives";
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
	const owners = [proc(4242, 500), proc(6161, 2000)];
	expect(ownedTagged("s1", [own, foreign, orphan, reused, other, legacy, malformed], () => owners)).toEqual([
		own,
		orphan,
		reused,
	]);
});

describe("a leftover with a parent that the lookup has no record of", () => {
	const CHILD = 100;
	const OTHER = 101;
	const SERVICE = 200;
	const WRAPPER = 300;
	const PARENT = 400;

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * The leftovers named while `SERVICE` runs. `tagged` and `untagged` give the parent of each process that has a
	 * record: the session's own, and the rest. `PARENT` has none: `signal` is how the system answers signal 0 to it.
	 */
	function leftovers(
		tagged: Array<[pid: number, ppid: number]>,
		untagged: Array<[pid: number, ppid: number]>,
		signal: "found" | "EPERM" | "ESRCH",
	): number[] {
		const records = new Map([[SERVICE, 1], ...untagged]);
		vi.spyOn(natives, "listProcessesWithEnvPrefix").mockReturnValue(
			tagged.map(([pid, ppid]) => ({ ...proc(pid, 1000, bashSessionTag("s1")), sid: 1, ppid })),
		);
		vi.spyOn(natives, "processInfo").mockImplementation(pids =>
			pids.flatMap(pid => {
				const ppid = records.get(pid);
				return ppid === undefined ? [] : { ...proc(pid, 1000), ppid };
			}),
		);
		vi.spyOn(process, "kill").mockImplementation(pid => {
			if (pid === PARENT && signal !== "found") throw Object.assign(new Error(signal), { code: signal });
			return true;
		});
		return listLeftoverProcesses("s1", [], [SERVICE], () => []).map(root => root.pid);
	}

	// If this regresses, a service's process below a hidden one, such as root's `sudo`, is killed at session end.
	it.each(["found", "EPERM"] as const)("is left alone while that parent lives (kill: %s), no other is", signal => {
		const tagged: Array<[number, number]> = [
			[CHILD, WRAPPER],
			[OTHER, 1],
		];
		expect(leftovers(tagged, [[WRAPPER, PARENT]], signal)).toEqual([OTHER]);
	});

	it("is named when that parent is gone", () => {
		expect(leftovers([[CHILD, WRAPPER]], [[WRAPPER, PARENT]], "ESRCH")).toEqual([CHILD]);
	});

	// If this regresses, an omp below a hidden process, such as root's `login`, names no leftover beside a service.
	it("is named when omp itself runs below that parent", () => {
		const omp: Array<[number, number]> = [
			[process.pid, WRAPPER],
			[WRAPPER, PARENT],
		];
		expect(leftovers([[CHILD, process.pid]], omp, "EPERM")).toEqual([CHILD]);
		// Its own parent gone, the child was handed to the one above omp.
		expect(leftovers([[CHILD, PARENT]], omp, "EPERM")).toEqual([CHILD]);
	});
});

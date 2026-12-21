import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readCgroupLimits } from "@oh-my-pi/pi-utils/cgroup";

const GiB = 1024 ** 3;

describe("readCgroupLimits", () => {
	const roots: string[] = [];
	afterEach(() => {
		for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
	});

	/** A filesystem root holding `files` (paths relative to it). */
	function fixture(files: Record<string, string>): string {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cgroup-"));
		roots.push(root);
		for (const file in files) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), files[file]);
		}
		return root;
	}

	it("reads v2 memory.max and a cpu.max quota", () => {
		const root = fixture({
			"proc/self/cgroup": "0::/\n",
			"sys/fs/cgroup/memory.max": `${2 * GiB}\n`,
			"sys/fs/cgroup/cpu.max": "150000 100000\n",
		});
		expect(readCgroupLimits(root)).toEqual({ memoryBytes: 2 * GiB, cpuCores: 1.5 });
	});

	it("takes the tightest v2 limit along the ancestors and treats max as unlimited", () => {
		const root = fixture({
			"proc/self/cgroup": "0::/job/step\n",
			"sys/fs/cgroup/job/step/memory.max": "max\n",
			"sys/fs/cgroup/job/step/cpu.max": "max 100000\n",
			"sys/fs/cgroup/job/memory.max": `${GiB}\n`,
			"sys/fs/cgroup/memory.max": `${4 * GiB}\n`,
		});
		expect(readCgroupLimits(root)).toEqual({ memoryBytes: GiB });
	});

	it("falls back to the mount's own files when the host's cgroup path is not mounted", () => {
		const root = fixture({
			"proc/self/cgroup": "0::/system.slice/docker-abc.scope\n",
			"sys/fs/cgroup/memory.max": `${2 * GiB}\n`,
		});
		expect(readCgroupLimits(root)).toEqual({ memoryBytes: 2 * GiB });
	});

	it("reads v1 memory.limit_in_bytes and the CFS quota from a joint cpu,cpuacct mount", () => {
		const root = fixture({
			"proc/self/cgroup": "12:memory:/docker/abc\n4:cpu,cpuacct:/docker/abc\n1:name=systemd:/docker/abc\n",
			"sys/fs/cgroup/memory/memory.limit_in_bytes": `${512 * 1024 ** 2}\n`,
			"sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us": "200000\n",
			"sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us": "100000\n",
		});
		expect(readCgroupLimits(root)).toEqual({ memoryBytes: 512 * 1024 ** 2, cpuCores: 2 });
	});

	it("reports nothing for v1's unlimited values or without cgroup membership", () => {
		const unlimited = fixture({
			"proc/self/cgroup": "12:memory:/\n4:cpu,cpuacct:/\n",
			"sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
			"sys/fs/cgroup/cpu,cpuacct/cpu.cfs_quota_us": "-1\n",
			"sys/fs/cgroup/cpu,cpuacct/cpu.cfs_period_us": "100000\n",
		});
		expect(readCgroupLimits(unlimited)).toEqual({});
		expect(readCgroupLimits(fixture({}))).toEqual({});
	});
});

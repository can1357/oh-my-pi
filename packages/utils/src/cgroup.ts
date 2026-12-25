/**
 * Memory and CPU limits of the cgroup this process runs in (Linux).
 *
 * Inside a container `free`, `/proc/meminfo` and `nproc` report the host's
 * memory and CPUs, while the kernel enforces the container's cgroup: past
 * `memory.max` (v1 `memory.limit_in_bytes`) the out-of-memory killer ends a
 * process, and a `cpu.max` quota (v1 `cpu.cfs_quota_us`) throttles every
 * thread beyond it. A limit set on any ancestor cgroup applies too, so the
 * tightest one along the path from the process's cgroup up to the mount wins.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/** Limits the kernel enforces on this process's cgroup; a field is absent when unlimited or unknown. */
export interface CgroupLimits {
	/** Memory limit in bytes. */
	memoryBytes?: number;
	/** CPU time quota in cores: quota over period (1.5 = one and a half CPUs' worth). */
	cpuCores?: number;
}

/** cgroup v1 reports "unlimited" as the page-counter maximum (about 2^63, page-aligned). */
const V1_UNLIMITED = 2 ** 60;

/**
 * Read the cgroup limits of the calling process. `root` is the filesystem root holding `proc/self/cgroup`
 * and `sys/fs/cgroup` (`/` but in tests). Returns no fields off Linux, without cgroups, or when nothing is
 * limited; never throws.
 */
export function readCgroupLimits(root = "/"): CgroupLimits {
	const membership = readText(path.join(root, "proc/self/cgroup"));
	if (membership === undefined) return {};
	const mount = path.join(root, "sys/fs/cgroup");
	let memoryBytes: number | undefined;
	let cpuCores: number | undefined;
	// `hierarchy-ID:controller-list:cgroup-path`; v2's single hierarchy lists no controllers.
	for (const line of membership.split("\n")) {
		const first = line.indexOf(":");
		const second = line.indexOf(":", first + 1);
		if (first < 0 || second < 0) continue;
		const controllers = line.slice(first + 1, second);
		const cgroup = line.slice(second + 1);
		if (controllers === "") {
			for (const dir of ancestry(mount, cgroup)) {
				memoryBytes = tighter(memoryBytes, parseCount(readText(path.join(dir, "memory.max"))));
				cpuCores = tighter(cpuCores, parseCpuMax(readText(path.join(dir, "cpu.max"))));
			}
			continue;
		}
		const names = controllers.split(",");
		if (names.includes("memory")) {
			for (const dir of ancestry(v1Mount(mount, controllers, "memory"), cgroup)) {
				const limit = parseCount(readText(path.join(dir, "memory.limit_in_bytes")));
				memoryBytes = tighter(memoryBytes, limit !== undefined && limit < V1_UNLIMITED ? limit : undefined);
			}
		}
		if (names.includes("cpu")) {
			for (const dir of ancestry(v1Mount(mount, controllers, "cpu"), cgroup)) {
				const quota = parseCount(readText(path.join(dir, "cpu.cfs_quota_us")));
				const period = parseCount(readText(path.join(dir, "cpu.cfs_period_us")));
				if (quota !== undefined && period) cpuCores = tighter(cpuCores, quota / period);
			}
		}
	}
	const limits: CgroupLimits = {};
	if (memoryBytes !== undefined) limits.memoryBytes = memoryBytes;
	if (cpuCores !== undefined) limits.cpuCores = cpuCores;
	return limits;
}

/** A v1 controller's hierarchy: mounted under its controller list (`cpu,cpuacct`) or its own name. */
function v1Mount(mount: string, controllers: string, name: string): string {
	const joint = path.join(mount, controllers);
	return fs.existsSync(joint) ? joint : path.join(mount, name);
}

/**
 * The cgroup's directory and each ancestor's up to the mount. Directories absent from this mount namespace
 * (a container without its own cgroup namespace sees the host's path but mounts only its own cgroup) are
 * skipped by the reads.
 */
function* ancestry(mount: string, cgroup: string): Generator<string> {
	let dir = path.posix.normalize(`/${cgroup}`);
	while (true) {
		yield path.join(mount, dir);
		if (dir === "/") return;
		dir = path.posix.dirname(dir);
	}
}

function readText(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/** A non-negative integer file; `max`, `-1` (v1's unlimited quota) and absence are no limit. */
function parseCount(text: string | undefined): number | undefined {
	const value = text?.trim();
	if (!value || !/^\d+$/.test(value)) return undefined;
	return Number(value);
}

/** v2 `cpu.max`: `$MAX $PERIOD`, `max` for no quota. */
function parseCpuMax(text: string | undefined): number | undefined {
	const [max, period] = text?.trim().split(/\s+/) ?? [];
	const quota = parseCount(max);
	const length = parseCount(period);
	return quota !== undefined && length ? quota / length : undefined;
}

function tighter(current: number | undefined, next: number | undefined): number | undefined {
	if (next === undefined) return current;
	return current === undefined ? next : Math.min(current, next);
}

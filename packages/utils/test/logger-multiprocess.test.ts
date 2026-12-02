import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { localDay } from "../src/dirs";

const loggerModuleUrl = pathToFileURL(path.join(import.meta.dir, "../src/logger.ts")).href;
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

/** Local `YYYY-MM-DD` of the day `daysAgo` days before `base`, as the sink names its files. */
function localDayBefore(base: Date, daysAgo: number): string {
	const date = new Date(base);
	date.setDate(date.getDate() - daysAgo);
	return localDay(date);
}

/** Runs a short-lived process that logs one record into `logsDir` and closes its sink; returns its pid. */
async function runInvocation(logsDir: string): Promise<number> {
	const probePath = path.join(await tempDir("omp-logger-probe-"), "probe.ts");
	await Bun.write(
		probePath,
		`import { info, setTransports } from ${JSON.stringify(loggerModuleUrl)};
setTransports({ file: ${JSON.stringify(logsDir)} });
info("multiprocess probe");
await new Promise<void>(resolve => setImmediate(resolve));
setTransports({ file: false });
`,
	);
	const proc = Bun.spawn([process.execPath, probePath], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
	expect(await proc.exited, await new Response(proc.stderr).text()).toBe(0);
	return proc.pid;
}

async function writeAged(logsDir: string, name: string, mtimeSec?: number): Promise<void> {
	await Bun.write(path.join(logsDir, name), name);
	if (mtimeSec !== undefined) await fs.utimes(path.join(logsDir, name), mtimeSec, mtimeSec);
}

describe("multiprocess file logging", () => {
	it("prunes completed PID namespaces across short-lived invocations", async () => {
		const logsDir = await tempDir("omp-logger-retention-");
		// macOS process identifiers are far below these values, so the fixtures are deterministically completed
		// rather than briefly lingering as zombies.
		const exitedPids = [9_000_001, 9_000_002];
		const seedPid = await runInvocation(logsDir);
		const seedDate = (await fs.readdir(logsDir))
			.find(name => name.endsWith(`.${seedPid}.log`))
			?.match(/^omp\.(\d{4}-\d{2}-\d{2})\./)?.[1];
		if (!seedDate) throw new Error("probe did not create a dated log");
		const baseDate = new Date(`${seedDate}T12:00:00`);
		const retainedNames: string[] = [];
		const expiredNames: string[] = [];
		for (const pid of exitedPids) {
			for (let daysAgo = -1; daysAgo <= 5; daysAgo++) {
				const name = `omp.${localDayBefore(baseDate, daysAgo)}.${pid}.log`;
				await writeAged(logsDir, name, 2);
				(daysAgo > 0 && daysAgo < 5 ? retainedNames : expiredNames).push(name);
			}
			const rolloverName = `omp.${localDayBefore(baseDate, 0)}.${pid}.log.1`;
			await writeAged(logsDir, rolloverName, 2);
			retainedNames.push(rolloverName);
			await Bun.write(path.join(logsDir, `.omp.${pid}-audit.json`), "{}");
		}

		await runInvocation(logsDir);
		await runInvocation(logsDir);

		const entries = await fs.readdir(logsDir);
		for (const expected of retainedNames) expect(entries).toContain(expected);
		for (const expired of expiredNames) expect(entries).not.toContain(expired);
		expect(entries.filter(name => name.endsWith(".log.1"))).toHaveLength(exitedPids.length);
		// Completed-process audits from earlier releases are removed, and the current sink tracks its rotations in
		// memory without writing one.
		expect(entries.filter(name => name.endsWith("-audit.json"))).toEqual([]);
	});

	it("ages out legacy shared daily logs and hash-named audits past the retention window", async () => {
		const logsDir = await tempDir("omp-logger-legacy-");
		const day = (daysAgo: number) => localDayBefore(new Date(), daysAgo);
		const expired = [
			`omp.${day(30)}.log`,
			`omp.${day(30)}.log.1`,
			`omp.${day(30)}.log.gz`,
			`omp.${day(30)}.log.2.gz`,
		];
		const expiredAudit = ".0123456789abcdef0123456789abcdef01234567-audit.json";
		const retained = [
			`omp.${day(1)}.log`,
			`omp.${day(1)}.log.gz`,
			".fedcba9876543210-audit.json",
			`omp.${day(0)}.${process.pid}.log`,
			`omp.${day(0)}.${process.pid}.log.1`,
			`omp.${day(30)}.${process.pid}.log`,
			`.omp.${process.pid}-audit.json`,
		];
		for (const name of [...expired, ...retained]) await writeAged(logsDir, name);
		await writeAged(logsDir, expiredAudit, (Date.now() - 30 * 24 * 60 * 60 * 1000) / 1000);

		await runInvocation(logsDir);

		const entries = await fs.readdir(logsDir);
		for (const name of [...expired, expiredAudit]) expect(entries).not.toContain(name);
		for (const name of retained) expect(entries).toContain(name);
	});
});

import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, RunTrace, Shell, type ShellJobEvent, type ShellJobInfo } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isShellTrace } from "@oh-my-pi/pi-wire";

it("cancels a disowned nohup unit during another native run without disturbing its sibling or root", async () => {
	const dir = TempDir.createSync("omp-unit-transport-");
	const shell = new Shell();
	const exits = new Map<number, ShellJobEvent>();
	const waiters = new Map<number, (event: ShellJobEvent) => void>();
	const waitExit = (token: number): Promise<ShellJobEvent> => {
		const event = exits.get(token);
		if (event) return Promise.resolve(event);
		const { promise, resolve } = Promise.withResolvers<ShellJobEvent>();
		waiters.set(token, resolve);
		return promise;
	};
	shell.onJobEvent((error, event) => {
		if (!error && event.kind === "settled") {
			exits.set(event.token, event);
			waiters.get(event.token)?.(event);
		}
	});
	let units: ShellJobInfo[] = [];
	let busy: Promise<unknown> | undefined;
	try {
		const result = await shell.run({
			cwd: dir.path(),
			observeJobs: true,
			jobLimit: 2,
			command:
				"nohup sleep 30 & disown; (until test -e finish; do sleep 0.02; done; printf 'survived\\n'; exit 7) & echo started",
		});
		units = result.jobs;
		expect(result.exitCode).toBe(0);
		expect(new Set(units.map(job => job.token)).size).toBe(2);
		const target = units.find(job => job.command.includes("nohup"));
		const sibling = units.find(job => job !== target);
		if (!target || !sibling) throw new Error("missing native shell job");
		const started = Promise.withResolvers<void>();
		busy = shell.run(
			{ cwd: dir.path(), command: "echo busy; until test -e unblock; do sleep 0.02; done" },
			(error, chunk) => {
				if (!error && chunk.includes("busy")) started.resolve();
			},
		);
		await started.promise;
		expect(shell.cancelJob(target.token)).toBe(true);
		expect((await waitExit(target.token)).exit?.kind).toBe("cancelled");
		expect(shell.cancelJob(target.token)).toBe(false);
		expect(shell.jobExit(sibling.token)).toBeNull();
		await Bun.write(dir.join("finish"), "");
		expect((await waitExit(sibling.token)).exit).toMatchObject({ kind: "exited", status: 7 });
		expect(shell.jobExit(sibling.token)).toMatchObject({ kind: "exited", status: 7 });
		await Bun.write(dir.join("unblock"), "");
		await busy;
		expect(await shell.jobStreams(sibling.token)?.readLines(0, { from: 1, max: 1 })).toMatchObject({
			from: 1,
			lines: ["survived"],
		});
		shell.releaseJob(sibling.token);
		expect(shell.jobExit(sibling.token)).toBeNull();
		expect(shell.jobStreams(sibling.token)).toBeNull();
	} finally {
		await Bun.write(dir.join("unblock"), "");
		await busy;
		for (const { token } of units) {
			if (shell.cancelJob(token)) await waitExit(token);
			shell.releaseJob(token);
		}
		shell.onJobEvent(null);
		await dir.remove();
	}
});

it.skipIf(process.platform === "win32")(
	"cancels a touch-tracked disowned nohup unit that ignores TERM until its OS process exits",
	async () => {
		const dir = TempDir.createSync("omp-unit-touch-nohup-");
		const shell = new Shell();
		const script = path.join(dir.path(), "ignore-term.sh");
		const ready = path.join(dir.path(), "ready");
		let child: Process | null = null;
		let pid: number | undefined;
		try {
			await fs.writeFile(script, `#!/bin/sh\ntrap '' TERM\ntouch ${ready}\nexec /bin/sleep 60\n`, {
				mode: 0o755,
			});
			const routeId = `touch-job-${process.pid}-${Date.now()}`;
			const result = await shell.run({
				cwd: dir.path(),
				observeJobs: true,
				env: { PI_TOUCH_ID: routeId },
				filesystem: {
					nativeLocalPaths: true,
					handler: async () => {
						throw new Error("native paths must not call the filesystem handler");
					},
					onFileChange: () => {},
				},
				command: `export PI_TOUCH_ID=${routeId}; nohup ${script} & disown`,
			});
			expect(result.exitCode).toBe(0);
			const target = result.jobs.find(job => job.detached);
			if (!target?.pid) throw new Error(`missing tracked nohup job: ${JSON.stringify(result.jobs)}`);
			pid = target.pid;
			child = Process.fromPid(pid);
			if (!child) throw new Error("tracked nohup process is not running");

			for (let waited = 0; !(await Bun.file(ready).exists()); waited += 10) {
				if (waited >= 5_000) throw new Error("tracked nohup process did not report ready");
				await Bun.sleep(10);
			}

			expect(shell.cancelJob(target.token)).toBe(true);
			// The unit settles at TERM because its shell side unwinds; the OS process
			// itself must still die when TERM is ignored and escalation runs.
			expect(await child.waitForExit({ timeoutMs: 5_000 })).toBe(true);
			const deadline = Date.now() + 5_000;
			while (!shell.jobExit(target.token) && Date.now() < deadline) await Bun.sleep(20);
			expect(shell.jobExit(target.token)?.kind).toBe("cancelled");
		} finally {
			if (pid !== undefined) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
			shell.onJobEvent(null);
			await dir.remove();
		}
	},
	20_000,
);

it.skipIf(process.platform === "win32")(
	"host exit leaves externalHost children alive but stops interactive children",
	async () => {
		const children: Process[] = [];
		const host = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/shell-job-host.ts`], {
			stdout: "ignore",
			stderr: "inherit",
			timeout: 10_000,
			ipc(pid, sender) {
				// Pin the real child before allowing the host to dispose its manager and exit.
				if (typeof pid === "number") {
					const child = Process.fromPid(pid);
					if (child) children.push(child);
				}
				sender.send("release");
			},
		});
		try {
			expect(await host.exited).toBe(0);
			const [external, interactive] = children;
			if (!external || !interactive) throw new Error("host did not launch both external children");
			expect(await interactive.waitForExit({ timeoutMs: 1_000 })).toBe(true);
			expect(await external.waitForExit({ timeoutMs: 100 })).toBe(false);
		} finally {
			for (const child of children) child.killTree();
		}
	},
	15_000,
);

it("does not attribute background output to the function that launched the job", async () => {
	const command = "f() { echo background & wait; }; f; echo foreground";
	const trace = new RunTrace(command);
	await new Shell().run({ command, observeJobs: true, trace });
	const snapshot: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(snapshot)) throw new Error("Invalid shell trace");
	const output = snapshot.history?.filter(event => event.kind === "Output");
	expect(output?.map(event => [event.text, event.command?.vpid === snapshot.rootVpid])).toEqual([
		["background\n", false],
		["foreground\n", true],
	]);
});

function nextSettlement(shell: Shell): Promise<ShellJobEvent> {
	const { promise, resolve, reject } = Promise.withResolvers<ShellJobEvent>();
	shell.onJobEvent((error, event) => {
		if (error) reject(error);
		else if (event.kind === "settled") resolve(event);
	});
	return promise;
}

it("keeps waited children's output in the settled background group's stream", async () => {
	using dir = TempDir.createSync("omp-nested-job-");
	const shell = new Shell();
	const settled = nextSettlement(shell);
	try {
		// Hold the first child across the run boundary; start the second after it.
		const { jobs } = await shell.run({
			cwd: dir.path(),
			observeJobs: true,
			command: `(
				(until test -e go; do sleep 0.01; done; echo first) &
				wait
				(echo second >&2 & wait) &
				wait
				echo done
			) &`,
		});
		await Bun.write(dir.join("go"), "");
		expect(jobs).toHaveLength(1);
		const { token } = jobs[0];
		expect(await settled).toMatchObject({ token, exit: { status: 0 }, children: [] });
		expect(shell.jobStreams(token)?.read(0)?.data.toString()).toBe("first\nsecond\ndone\n");
		shell.releaseJob(token);
	} finally {
		shell.onJobEvent(null);
	}
});

it("keeps a surviving child's later output out of its settled parent's stream", async () => {
	using dir = TempDir.createSync("omp-surviving-job-");
	const shell = new Shell();
	const parentDone = nextSettlement(shell);
	try {
		const { jobs } = await shell.run({
			cwd: dir.path(),
			observeJobs: true,
			command: `(
				(until test -e child; do sleep 0.01; done; echo late) &
				until test -e parent; do sleep 0.01; done
				echo early
			) &`,
		});
		// Let the run publish the parent, then let the parent publish the child.
		await Bun.write(dir.join("parent"), "");
		const parent = await parentDone;
		const childDone = nextSettlement(shell);
		await Bun.write(dir.join("child"), "");
		expect(parent).toMatchObject({ token: jobs[0].token, children: [{ parent: jobs[0].token }] });
		const child = await childDone;
		expect(parent.children?.[0].token).toBe(child.token);
		expect(shell.jobStreams(parent.token)?.read(0)?.data.toString()).toBe("early\n");
		expect(shell.jobStreams(child.token)?.read(0)?.data.toString()).toBe("late\n");
		shell.releaseJob(child.token);
		shell.releaseJob(parent.token);
	} finally {
		shell.onJobEvent(null);
	}
});

it("does not publish an in-command wait as a new shell job", async () => {
	const shell = new Shell();
	const result = await shell.run({ command: "(exit 8) & wait $!", observeJobs: true, jobLimit: 1 });
	expect(result.exitCode).toBe(8);
	expect(result.jobs).toEqual([]);
});

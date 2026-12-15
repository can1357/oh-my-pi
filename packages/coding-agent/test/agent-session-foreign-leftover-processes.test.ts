import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Subprocess } from "bun";
import { useSessionHarness } from "./helpers/agent-session-9";

const SRC = path.resolve(import.meta.dir, "../src");

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Even with interactive cleanup enabled, a second omp opening the same session id
 * must leave a live owner's processes alone. When the owner dies, its leftovers are reclaimable.
 */
describe.skipIf(process.platform === "win32")("AgentSession leftovers of another omp process", () => {
	const h = useSessionHarness({});
	let worker: Subprocess | undefined;
	let leftoverPid = 0;

	afterEach(() => {
		worker?.kill("SIGKILL");
		worker = undefined;
		if (leftoverPid > 0 && alive(leftoverPid)) process.kill(leftoverPid, "SIGKILL");
		leftoverPid = 0;
	});

	/** Another omp process whose bash tool leaves `cmd &` running under this session's id; resolves with the leftover's pid and a session manager sharing that id. */
	async function startForeignLeftover() {
		const dir = h.dir.path();
		const sessionManager = SessionManager.inMemory(dir);
		const sessionId = sessionManager.getSessionId();
		const pidFile = path.join(dir, "leftover.pid");
		await Bun.write(
			path.join(dir, "sleeper.ts"),
			`await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));\nawait Bun.sleep(300_000);\n`,
		);
		await Bun.write(
			path.join(dir, "worker.ts"),
			`import { Settings } from ${JSON.stringify(`${SRC}/config/settings`)};
import { BashTool } from ${JSON.stringify(`${SRC}/tools/bash`)};
const tool = new BashTool({
	cwd: ${JSON.stringify(dir)},
	hasUI: false,
	skills: [],
	getSessionFile: () => null,
	getSessionId: () => ${JSON.stringify(sessionId)},
	settings: Settings.isolated({
		"bashInterceptor.enabled": false,
	}),
	getClientBridge: () => undefined,
} as never);
await tool.execute("call-bg", {
	command: ${JSON.stringify(`'${process.execPath}' '${path.join(dir, "sleeper.ts")}' >/dev/null 2>&1 &`)},
});
await Bun.sleep(300_000);
`,
		);
		worker = Bun.spawn([process.execPath, path.join(dir, "worker.ts")], {
			cwd: dir,
			stdio: ["ignore", "ignore", "inherit"],
		});

		// A separate process's spawn has no event to await: poll its pid file, bounded at ~30s (cold bash tool import).
		for (let i = 0; i < 3000 && !leftoverPid; i++) {
			await Bun.sleep(10);
			if (fs.existsSync(pidFile)) leftoverPid = Number(fs.readFileSync(pidFile, "utf8")) || 0;
		}
		expect(leftoverPid).toBeGreaterThan(0);
		if (process.platform === "linux") {
			expect(fs.readFileSync(`/proc/${leftoverPid}/environ`, "utf8")).toContain(`OMP_BASH_SESSION=${sessionId}`);
		}
		/** Resume interactively with the same session id and no registered services. */
		const disposeSession = async () => {
			const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
			const listing = vi
				.spyOn(services, "listRegisteredServices")
				.mockResolvedValue({ pids: [], services: new Set() });
			try {
				await h
					.create({
						sessionManager,
						settings,
						evalToolSession: {
							cwd: dir,
							hasUI: false,
							backgroundLifecycle: "interactive",
							settings,
							getSessionId: () => sessionId,
							getSessionFile: () => null,
							getSessionSpawns: () => "*",
						},
					})
					.session.dispose();
			} finally {
				listing.mockRestore();
			}
		};
		return { pid: leftoverPid, disposeSession };
	}

	it("does not reap a process another live omp's bash call left running under the same session id", async () => {
		const { pid, disposeSession } = await startForeignLeftover();
		await disposeSession();
		// Proving a kill did not happen needs a real window: the SIGKILL would have landed in it.
		await Bun.sleep(200);
		expect(alive(pid)).toBe(true);
	}, 60_000);

	it("reaps the `&` leftover of an omp that died without its session-end reap", async () => {
		const { pid, disposeSession } = await startForeignLeftover();
		worker?.kill("SIGKILL");
		await worker?.exited;
		expect(alive(pid)).toBe(true);

		await disposeSession();
		// The SIGKILL is sent before dispose resolves; the process table drops the pid once it lands.
		for (let i = 0; i < 500 && alive(pid); i++) await Bun.sleep(10);
		expect(alive(pid)).toBe(false);
	}, 60_000);
});

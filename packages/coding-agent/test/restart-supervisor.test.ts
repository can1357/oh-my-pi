import { expect, test } from "bun:test";
import * as path from "node:path";
import { Process, ProcessStatus, PtySession } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../src/session/session-manager";
import { IsolatedDaemon } from "./fixtures/daemon-harness";

const answer = "Saved answer for the restart regression";
const resumePrefix = ["omp-wrapper", "--"];

/** Decoded argv of the newest OSC 7577 report in `text`. */
function lastReportArgv(text: string): string[] | undefined {
	const report = text.match(/\x1b\]7577;[^\x1b]*\x1b\\/g)?.at(-1);
	const argv = report?.match(/[;:]argv=([^:]*)/)?.[1];
	return argv?.split(",").map(part => Buffer.from(part, "base64").toString("utf8"));
}

async function createJournal(cwd: string): Promise<string> {
	const session = SessionManager.create(cwd, path.join(cwd, "sessions"));
	try {
		session.appendMessage({ role: "user", content: "Saved question", timestamp: 1 });
		session.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			api: "anthropic-messages",
			content: [{ type: "text", text: answer }],
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			timestamp: 2,
		});
		await session.ensureOnDisk();
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return file;
	} finally {
		await session.close();
	}
}

test("two terminal restarts reopen the journal, keep the --resume-prefix launch flag, and retain no previous runtime", async () => {
	using dir = TempDir.createSync("omp-supervised-restart-");
	const cwd = dir.path();
	const file = await createJournal(cwd);
	// The runtime is not a test runner, so its agent mesh starts a daemon: one this test owns and shuts down.
	await using daemon = await IsolatedDaemon.create();
	const args = [
		path.join(import.meta.dir, "../src/cli.ts"),
		"--offline",
		"--no-tools",
		"--no-extensions",
		"--no-context-files",
		"--prepaint=off",
		`--resume=${file}`,
		"--resume-prefix",
		JSON.stringify(resumePrefix),
	];
	if (process.platform !== "win32") args.unshift(path.join(import.meta.dir, "fixtures/restart-supervisor.ts"));

	const pty = new PtySession();
	let output = "";
	let changed = Promise.withResolvers<void>();
	let settled = false;
	const done = pty
		.startArgv(
			{
				application: process.execPath,
				args,
				cwd,
				env: {
					TERM: "xterm-256color",
					PI_CODING_AGENT_DIR: path.join(cwd, "agent"),
					OSC7577_TOKEN: "supervised-restart-token-0123",
					// The CI runner sets this to 1, which makes omp treat its terminal as headless and report nothing.
					PI_TEST_RUNTIME: "",
					OMP_DAEMON_DIR: daemon.dir,
				},
				cols: 100,
				rows: 40,
				timeoutMs: 20_000,
			},
			(error, chunk) => {
				if (error) changed.reject(error);
				else {
					output += chunk;
					changed.resolve();
				}
			},
		)
		.finally(() => {
			settled = true;
			changed.resolve();
		});
	try {
		let previous: Process | undefined;
		for (const command of ["/restart", "/restart", "/quit"]) {
			if (previous) {
				// The old runtime may redraw the answer after receiving /restart.
				// Wait for it to exit rather than mistaking that output for the replacement.
				expect(await previous.waitForExit({ timeoutMs: 15_000 })).toBe(true);
				expect(previous.status()).toBe(ProcessStatus.Exited);
			}
			let children: Process[] = [];
			let renderedAnswer = false;
			while (!settled) {
				// Teardown disables bracketed paste; the replacement enables it before
				// its first frame. Ignore any delayed redraw from the old runtime.
				const stopped = previous ? output.indexOf("\x1b[?2004l") : -1;
				const started = previous && stopped >= 0 ? output.indexOf("\x1b[?2004h", stopped) : -1;
				renderedAnswer = previous ? started >= 0 && output.indexOf(answer, started) >= 0 : output.includes(answer);
				const launcher = Process.fromPid(pty.pid() ?? 0);
				children = launcher?.children().filter(child => child.status() === ProcessStatus.Running) ?? [];
				if (renderedAnswer && children.length > 0 && lastReportArgv(output)) break;
				await changed.promise;
				changed = Promise.withResolvers<void>();
			}
			if (!renderedAnswer) throw new Error(`Saved answer did not appear after restart: ${output.slice(-1200)}`);
			expect(lastReportArgv(output)?.slice(0, 2)).toEqual(resumePrefix);
			expect(children).toHaveLength(1);
			const runtime = children[0];
			if (previous) expect(runtime?.pid).not.toBe(previous.pid);
			previous = runtime;
			output = "";
			pty.write(`${command}\r`);
		}
		expect(await done).toMatchObject({ exitCode: 0, timedOut: false });
		expect(previous?.status()).toBe(ProcessStatus.Exited);
	} finally {
		if (!settled) pty.kill();
		await done;
	}
}, 25_000);

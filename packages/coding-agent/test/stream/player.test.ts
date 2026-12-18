import { describe, expect, it } from "bun:test";
import * as path from "node:path";

describe("playRecording", () => {
	it("seeks through idle-capped frames and reconstructs earlier rows after the final frame", async () => {
		const script = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
const recording = {
	header: { cols: 80, rows: 24 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["first", "unchanged"] } },
		{ at: 3_600_000, frame: { t: "patch", rows: 2, ops: [[0, "five"]] } },
		{ at: 3_605_000, frame: { t: "reset" } },
		{ at: 3_605_000, frame: { t: "viewport", rows: ["ten"] } },
		{ at: 3_610_000, frame: { t: "patch", rows: 1, ops: [[0, "fifteen"]] } },
		{ at: 3_615_000, frame: { t: "viewport", rows: ["twenty"] } },
	],
};
const playing = playRecording(recording, { speed: 2, idleLimitMs: 5_000 });
await Bun.sleep(0);
for (const key of [" \\x1b[H", "\\x1b[C", "\\x1b[1;2C", "\\x1b[1;2D", "\\x1b[D", "\\x1b[F", "\\x1b[H", "q"]) {
	process.stdout.write("\\0");
	process.stdin.emit("data", Buffer.from(key));
	await Bun.sleep(0);
}
await playing;
`;
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		const [, , right, fastForward, rewind, left, end, home] = stdout.split("\0");
		expect(right).toContain("five");
		expect(right).toContain("0:05 / 0:20");
		expect(fastForward).toContain("twenty");
		expect(fastForward).toContain("Paused");
		expect(rewind).toContain("five");
		expect(rewind).toContain("unchanged");
		expect(rewind).not.toContain("twenty");
		expect(left).toContain("first");
		expect(end).toContain("twenty");
		expect(home).toContain("first");
		expect(home).toContain("0:00 / 0:20");
	});

	it.skipIf(process.platform === "win32")("restores autowrap and cursor on SIGTERM during playback", async () => {
		const script = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
import { postmortem } from "@oh-my-pi/pi-utils";

postmortem.installProcessHandlers();
const recording = {
	header: {
		ompcast: 1,
		cols: 80,
		rows: 24,
		title: "test",
		createdAt: "2026-01-01T00:00:00.000Z",
	},
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["hello"] } },
		{ at: 10_000, frame: { t: "viewport", rows: ["world"] } },
	],
};
void playRecording(recording, { speed: 1 });
`;
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const watchdog = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {}
		}, 15_000);
		try {
			const reader = proc.stdout.getReader();
			const decoder = new TextDecoder();
			let stdout = "";
			let sentSigterm = false;
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				stdout += decoder.decode(value, { stream: true });
				if (!sentSigterm && stdout.includes("\x1b[?25l")) {
					sentSigterm = true;
					proc.kill("SIGTERM");
				}
			}
			stdout += decoder.decode();
			const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
			expect(sentSigterm).toBe(true);
			expect(stderr).toBe("");
			expect(exitCode).toBe(143);
			expect(stdout).toContain("\x1b[?7h");
			expect(stdout).toContain("\x1b[?25h");
		} finally {
			clearTimeout(watchdog);
		}
	});

	it("cleans up without throwing when invoked during an active postmortem.cleanup() pass", async () => {
		const script = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
import { postmortem } from "@oh-my-pi/pi-utils";

const beforeListeners = process.stdout.rawListeners("resize").length;
const recording = {
	header: {
		ompcast: 1,
		cols: 80,
		rows: 24,
		title: "cleanup-overlap",
		createdAt: "2026-01-01T00:00:00.000Z",
	},
	events: [{ at: 0, frame: { t: "viewport", rows: ["frame"] } }],
};

let playPromise;
const unregister = postmortem.register("trigger-play-during-cleanup", () => {
	playPromise = playRecording(recording, { speed: 1 });
});
try {
	await postmortem.cleanup();
	await playPromise;
} finally {
	unregister();
}

if (process.stdout.rawListeners("resize").length !== beforeListeners) {
	throw new Error("expected resize listener count to match beforeListeners");
}
`;
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
		expect(stdout).toContain("\x1b[?7h");
		expect(stdout).toContain("\x1b[?25h");
		expect(stdout).not.toContain("frame");
	});

	it("ignores stream EIO errors emitted after write callback during postmortem cleanup", async () => {
		const script = `
import { Writable } from "node:stream";
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
import { postmortem } from "@oh-my-pi/pi-utils";

const stdoutDescriptor = Object.getOwnPropertyDescriptor(process, "stdout");
const failures = [];
process.on("uncaughtException", err => failures.push(err.code));
const target = new Writable({
	write(bytes, _enc, done) {
		done(bytes.includes("\\x1b[?25h") ? Object.assign(new Error("revoked"), { code: "EIO" }) : undefined);
	},
});
Object.defineProperty(process, "stdout", { configurable: true, value: target });
const recording = {
	header: {
		ompcast: 1,
		cols: 80,
		rows: 24,
		title: "eio-cleanup",
		createdAt: "2026-01-01T00:00:00.000Z",
	},
	events: [{ at: 10_000, frame: { t: "viewport", rows: ["frame"] } }],
};
const p = playRecording(recording, { speed: 1 });
await postmortem.cleanup();
await p;
const { promise: nextTurn, resolve: onNextTurn } = Promise.withResolvers<void>();
setImmediate(onNextTurn);
await nextTurn;
Object.defineProperty(process, "stdout", stdoutDescriptor);
if (failures.length > 0) {
	throw new Error("unexpected uncaught errors: " + JSON.stringify(failures));
}
`;
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: path.resolve(import.meta.dir, "../../../.."),
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);
	});
});

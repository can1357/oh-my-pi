import { describe, expect, it } from "bun:test";
import * as path from "node:path";

describe("playRecording", () => {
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
});

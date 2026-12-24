import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const kittyModule = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const WORKSPACE_ROOT = path.resolve(import.meta.dir, "../../../..");

function createVt(columns: number, rows: number) {
	const term = KittyTerminal.createSync({ columns, rows, scrollback: 200, wasm: kittyModule });
	const screen = (): string[] => Array.from({ length: term.rows }, (_, y) => term.line(y).trimEnd());
	const scrollback = (): string[] =>
		Array.from({ length: term.scrollbackLength }, (_, i) => (term.scrollbackLine(i) ?? "").trimEnd());
	return {
		term,
		write: (chunk: string) => term.write(chunk),
		screen,
		scrollback,
		transcript: (): string[] => [...scrollback(), ...screen()],
	};
}

async function runPlayerScript(script: string, timeoutMs = 5_000) {
	const proc = Bun.spawn([process.execPath, "-e", script], {
		cwd: WORKSPACE_ROOT,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const watchdog = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill("SIGKILL");
		} catch {}
	}, timeoutMs);
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		return { exitCode, stdout, stderr, timedOut };
	} finally {
		clearTimeout(watchdog);
	}
}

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

	it("commits skipped history on forward seek/End and preserves visible transcript above a shorter viewport", async () => {
		const script = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 80 });
Object.defineProperty(process.stdout, "rows", { configurable: true, value: 6 });
const recording = {
	header: { cols: 80, rows: 6 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["v0a", "v0b"] } },
		{ at: 5_000, frame: { t: "history", rows: ["hist-1", "hist-2", "hist-3", "hist-4", "hist-5"] } },
		{ at: 5_000, frame: { t: "viewport", rows: ["v1a", "v1b"] } },
	],
};
const playing = playRecording(recording, { speed: 1 });
await Bun.sleep(0);
for (const key of ["\\x1b[F", "\\x1b[F", "q"]) {
	process.stdout.write("\\0");
	process.stdin.emit("data", Buffer.from(key));
	await Bun.sleep(0);
}
await playing;
`;
		const { exitCode, stdout, stderr, timedOut } = await runPlayerScript(script);
		expect(timedOut).toBe(false);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);

		const [initial, afterFirstEnd, afterSecondEnd, afterQuit] = stdout.split("\0");
		const vt = createVt(80, 6);
		vt.write(initial!);
		vt.write(afterFirstEnd!);

		const scrollbackAfterFirstEnd = vt.scrollback().filter(Boolean);
		expect(scrollbackAfterFirstEnd).toEqual(["hist-1", "hist-2"]);
		const screenAfterFirstEnd = vt.screen();
		expect(screenAfterFirstEnd.slice(0, 5)).toEqual(["hist-3", "hist-4", "hist-5", "v1a", "v1b"]);
		expect(screenAfterFirstEnd[5]).toContain("Paused");

		// Pressing End again while already paused on the final frame must neither
		// blank the visible transcript above the viewport nor duplicate scrollback.
		vt.write(afterSecondEnd!);
		expect(vt.scrollback().filter(Boolean)).toEqual(["hist-1", "hist-2"]);
		const screenAfterSecondEnd = vt.screen();
		expect(screenAfterSecondEnd.slice(0, 5)).toEqual(["hist-3", "hist-4", "hist-5", "v1a", "v1b"]);
		expect(screenAfterSecondEnd[5]).toContain("Paused");

		vt.write(afterQuit!);
		const finalTranscript = vt.transcript().filter(Boolean);
		expect(finalTranscript).toEqual(["hist-1", "hist-2", "hist-3", "hist-4", "hist-5", "v1a", "v1b"]);
	});

	it("does not duplicate committed history rows on rewind-then-replay and commits later history cleanly", async () => {
		const script = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 80 });
Object.defineProperty(process.stdout, "rows", { configurable: true, value: 6 });
const recording = {
	header: { cols: 80, rows: 6 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["v0"] } },
		{ at: 20, frame: { t: "history", rows: ["h1", "h2", "h3", "h4", "h5", "h6"] } },
		{ at: 20, frame: { t: "viewport", rows: ["v1"] } },
		{ at: 5_000, frame: { t: "history", rows: ["h7", "h8"] } },
		{ at: 5_000, frame: { t: "viewport", rows: ["v2"] } },
	],
};
const playing = playRecording(recording, { speed: 1 });
// Wait for at=20 to play naturally so h1..h6 commit via apply().
await Bun.sleep(100);
// Pause and rewind to t=0 so the home snapshot is deterministic.
process.stdout.write("\\0");
process.stdin.emit("data", Buffer.from(" \\x1b[H"));
await Bun.sleep(0);
// Resume and let playback replay at=20 through apply() again.
process.stdout.write("\\0");
process.stdin.emit("data", Buffer.from(" "));
await Bun.sleep(120);
// Seek to End to commit new uncommitted history h7..h8 after the rewind+replay.
process.stdout.write("\\0");
process.stdin.emit("data", Buffer.from("\\x1b[F"));
await Bun.sleep(0);
process.stdout.write("\\0");
process.stdin.emit("data", Buffer.from("q"));
await playing;
`;
		const { exitCode, stdout, stderr, timedOut } = await runPlayerScript(script);
		expect(timedOut).toBe(false);
		expect(stderr).toBe("");
		expect(exitCode).toBe(0);

		const [afterFirstPlay, atHome, afterReplay, afterEnd, afterQuit] = stdout.split("\0");
		const vt = createVt(80, 6);
		vt.write(afterFirstPlay!);
		expect(vt.transcript().filter(Boolean)).toEqual(["h1", "h2", "h3", "h4", "h5", "h6", "v1"]);

		// After Home, visible screen shows t=0 without later history rows.
		vt.write(atHome!);
		const homeScreen = vt.screen();
		expect(homeScreen.slice(0, 4)).toEqual(["", "", "", ""]);
		expect(homeScreen[4]).toBe("v0");

		// After replaying past at=20, native scrollback must NOT have duplicate h1..h6,
		// while the visible history tail above v1 is restored.
		vt.write(afterReplay!);
		const scrollbackAfterReplay = vt.scrollback().filter(Boolean);
		expect(scrollbackAfterReplay).toEqual(["h1"]);
		const screenAfterReplay = vt.screen();
		expect(screenAfterReplay.slice(0, 5)).toEqual(["h3", "h4", "h5", "h6", "v1"]);

		// Seeking forward to End commits h7..h8 seamlessly after h1..h6 with no missing or duplicated rows.
		vt.write(afterEnd!);
		expect(vt.scrollback().filter(Boolean)).toEqual(["h1", "h2", "h3", "h4"]);
		const screenAfterEnd = vt.screen();
		expect(screenAfterEnd.slice(0, 5)).toEqual(["h5", "h6", "h7", "h8", "v2"]);
		expect(screenAfterEnd[5]).toContain("Paused");

		vt.write(afterQuit!);
		expect(vt.transcript().filter(Boolean)).toEqual(["h1", "h2", "h3", "h4", "h5", "h6", "h7", "h8", "v2"]);
	});

	it("auto-exits on uninterrupted playback without showing the footer, and holds after a seek", async () => {
		const autoExitScript = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 80 });
Object.defineProperty(process.stdout, "rows", { configurable: true, value: 4 });
const recording = {
	header: { cols: 80, rows: 4 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["start"] } },
		{ at: 20, frame: { t: "viewport", rows: ["done"] } },
	],
};
await playRecording(recording, { speed: 1 });
`;
		const auto = await runPlayerScript(autoExitScript, 2_000);
		expect(auto.timedOut).toBe(false);
		expect(auto.stderr).toBe("");
		expect(auto.exitCode).toBe(0);
		expect(auto.stdout).toContain("done");
		expect(auto.stdout).not.toContain("Playing");
		expect(auto.stdout).not.toContain("Paused");

		const holdAfterSeekScript = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
const recording = {
	header: { cols: 80, rows: 6 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["start"] } },
		{ at: 5_000, frame: { t: "viewport", rows: ["done"] } },
	],
};
let finished = false;
const playing = playRecording(recording, { speed: 1 }).then(() => {
	finished = true;
});
await Bun.sleep(0);
process.stdin.emit("data", Buffer.from("\\x1b[F"));
await Bun.sleep(50);
if (finished) throw new Error("expected player to hold on final frame after seeking to End");
process.stdout.write("\\0");
process.stdin.emit("data", Buffer.from("\\x1b[H"));
await Bun.sleep(0);
process.stdout.write("\\0");
process.stdin.emit("data", Buffer.from("q"));
await playing;
`;
		const held = await runPlayerScript(holdAfterSeekScript, 3_000);
		expect(held.timedOut).toBe(false);
		expect(held.stderr).toBe("");
		expect(held.exitCode).toBe(0);
		const [atEnd, afterHome] = held.stdout.split("\0");
		expect(atEnd).toContain("done");
		expect(atEnd).toContain("Paused");
		expect(afterHome).toContain("start");

		const holdAfterPauseScript = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
const recording = {
	header: { cols: 80, rows: 6 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["start"] } },
		{ at: 30, frame: { t: "viewport", rows: ["done"] } },
	],
};
let finished = false;
const playing = playRecording(recording, { speed: 1 }).then(() => {
	finished = true;
});
await Bun.sleep(0);
// Pause then resume; playback should still hold once it reaches the end.
process.stdin.emit("data", Buffer.from(" "));
await Bun.sleep(0);
process.stdin.emit("data", Buffer.from(" "));
await Bun.sleep(120);
if (finished) throw new Error("expected player to hold on final frame after pausing during playback");
process.stdin.emit("data", Buffer.from("q"));
await playing;
`;
		const heldAfterPause = await runPlayerScript(holdAfterPauseScript, 3_000);
		expect(heldAfterPause.timedOut).toBe(false);
		expect(heldAfterPause.stderr).toBe("");
		expect(heldAfterPause.exitCode).toBe(0);
		expect(heldAfterPause.stdout).toContain("done");
		expect(heldAfterPause.stdout).toContain("Paused");
	});

	it("hides the footer during uninterrupted playback to avoid clipping full-height viewports and keeps history off the footer row when there is no prior region", async () => {
		const clipScript = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 80 });
Object.defineProperty(process.stdout, "rows", { configurable: true, value: 4 });
const recording = {
	header: { cols: 80, rows: 4 },
	events: [
		{ at: 0, frame: { t: "viewport", rows: ["row-1", "row-2", "row-3", "row-4"] } },
		{ at: 5_000, frame: { t: "viewport", rows: ["later-1", "row-2", "row-3", "row-4"] } },
	],
};
const playing = playRecording(recording, { speed: 1 });
await Bun.sleep(0);
// Pause -> footer appears; resume -> footer hides and top row returns; then quit.
for (const key of [" ", " ", "q"]) {
	process.stdout.write("\\0");
	process.stdin.emit("data", Buffer.from(key));
	await Bun.sleep(0);
}
await playing;
`;
		const clip = await runPlayerScript(clipScript);
		expect(clip.timedOut).toBe(false);
		expect(clip.stderr).toBe("");
		expect(clip.exitCode).toBe(0);

		const [playingOut, pausedOut, resumedOut] = clip.stdout.split("\0");
		const clipVt = createVt(80, 4);
		clipVt.write(playingOut!);
		expect(clipVt.screen()).toEqual(["row-1", "row-2", "row-3", "row-4"]);

		clipVt.write(pausedOut!);
		const pausedScreen = clipVt.screen();
		expect(pausedScreen.slice(0, 3)).toEqual(["row-2", "row-3", "row-4"]);
		expect(pausedScreen[3]).toContain("Paused");

		clipVt.write(resumedOut!);
		expect(clipVt.screen()).toEqual(["row-1", "row-2", "row-3", "row-4"]);

		const noPriorRegionScript = `
import { playRecording } from "@oh-my-pi/pi-coding-agent/stream/player";
Object.defineProperty(process.stdout, "columns", { configurable: true, value: 80 });
Object.defineProperty(process.stdout, "rows", { configurable: true, value: 5 });
const recording = {
	header: { cols: 80, rows: 5 },
	events: [
		{ at: 0, frame: { t: "history", rows: ["first-history", "second-history"] } },
		{ at: 5_000, frame: { t: "viewport", rows: ["later"] } },
	],
};
const playing = playRecording(recording, { speed: 1 });
await Bun.sleep(0);
for (const key of [" ", "q"]) {
	process.stdout.write("\\0");
	process.stdin.emit("data", Buffer.from(key));
	await Bun.sleep(0);
}
await playing;
`;
		const noRegion = await runPlayerScript(noPriorRegionScript);
		expect(noRegion.timedOut).toBe(false);
		expect(noRegion.stderr).toBe("");
		expect(noRegion.exitCode).toBe(0);

		const [histOnly, pausedWithFooter] = noRegion.stdout.split("\0");
		const regionVt = createVt(80, 5);
		regionVt.write(histOnly!);
		regionVt.write(pausedWithFooter!);
		const screenWithFooter = regionVt.screen();
		expect(screenWithFooter.slice(0, 4)).toEqual(["", "", "first-history", "second-history"]);
		expect(screenWithFooter[4]).toContain("Paused");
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

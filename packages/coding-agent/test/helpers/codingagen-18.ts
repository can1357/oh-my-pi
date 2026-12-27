import * as path from "node:path";
import * as vm from "node:vm";
import { $which } from "@oh-my-pi/pi-utils";
import { type Document, parseHTML } from "@oh-my-pi/pi-utils/dom";
import { Marked } from "@oh-my-pi/pi-utils/marked";
import { PYTHON_INTERRUPT_EVENT_ENV, WindowsInterruptEvent } from "../../src/eval/py/windows-interrupt";
import { compactionEntryLabel } from "../../src/session/compaction/transcript-label";
import { portableCompactionSymbols } from "../../src/session/compaction/portable-symbols";
import { conversationNodes } from "../../src/session/entry-branches";

/** One NDJSON frame the Python eval runner writes to stdout. */
export interface RunnerFrame {
	type?: string;
	id?: string;
	data?: string;
	status?: string;
	cancelled?: boolean;
	ename?: string;
	evalue?: string;
	traceback?: string[];
}

export const pythonPath = Bun.env.PYTHON ?? ($which("python3") ? "python3" : "python");
const runnerPath = path.resolve(import.meta.dir, "../../src/eval/py/runner.py");
const repoRoot = path.resolve(import.meta.dir, "../../../..");

/** A live `runner.py` subprocess driven over its stdin/stdout control channel. */
export interface PyRunner extends AsyncDisposable {
	send(request: Record<string, unknown>): void;
	nextFrame(): Promise<RunnerFrame>;
	/** Frames tagged `id`, through its done frame; frames of other ids are skipped. */
	framesOf(id: string): Promise<RunnerFrame[]>;
	/** Interrupts cell `id` as the host does: an `interrupt` request on POSIX, the named event on Windows. */
	interrupt(id: string): void;
	/** Sends `{ id, code, ...extra }` and returns {@link framesOf} that id. */
	cell(id: string, code: string, extra?: Record<string, unknown>): Promise<RunnerFrame[]>;
	/** Asks the runner to exit and resolves its exit code. */
	exit(): Promise<number>;
	stderr: Promise<string>;
}

let runnerCount = 0;

export function spawnRunner(): PyRunner {
	const env: Record<string, string | undefined> = { ...process.env, PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8" };
	const interruptEvent =
		process.platform === "win32"
			? WindowsInterruptEvent.create(`Local\\omp-test-python-interrupt-${process.pid}-${++runnerCount}`)
			: null;
	if (interruptEvent) env[PYTHON_INTERRUPT_EVENT_ENV] = interruptEvent.name;
	const proc = Bun.spawn([pythonPath, "-u", runnerPath], {
		cwd: repoRoot,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	const stderr = new Response(proc.stderr).text();
	const reader = proc.stdout.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	const send = (request: Record<string, unknown>) => {
		proc.stdin.write(`${JSON.stringify(request)}\n`);
		proc.stdin.flush();
	};
	const nextFrame = async (): Promise<RunnerFrame> => {
		while (true) {
			const newline = pending.indexOf("\n");
			if (newline >= 0) {
				const frame = JSON.parse(pending.slice(0, newline)) as RunnerFrame;
				pending = pending.slice(newline + 1);
				// Child processes write \r\n on Windows.
				if (typeof frame.data === "string") frame.data = frame.data.replaceAll("\r\n", "\n");
				return frame;
			}
			const { value, done } = await reader.read();
			if (done) throw new Error(`Python runner exited before frame: ${await stderr}`);
			pending += decoder.decode(value, { stream: true });
		}
	};
	const framesOf = async (id: string) => {
		const frames: RunnerFrame[] = [];
		while (true) {
			const frame = await nextFrame();
			if (frame.id !== id) continue;
			frames.push(frame);
			if (frame.type === "done") return frames;
		}
	};
	return {
		send,
		nextFrame,
		framesOf,
		stderr,
		interrupt(id) {
			if (interruptEvent) interruptEvent.set();
			else send({ id, type: "interrupt" });
		},
		cell(id, code, extra) {
			send({ id, code, ...extra });
			return framesOf(id);
		},
		exit() {
			send({ type: "exit" });
			proc.stdin.end();
			return proc.exited;
		},
		async [Symbol.asyncDispose]() {
			try {
				send({ type: "exit" });
				proc.stdin.end();
			} catch {
				// stdin may already be closed.
			}
			try {
				reader.releaseLock();
			} catch {
				// Reader may already be released.
			}
			proc.kill("SIGKILL");
			await proc.exited;
			interruptEvent?.close();
		},
	};
}

/** Concatenated stdout data of `frames`. */
export function stdoutOf(frames: RunnerFrame[]): string {
	return frames
		.filter(frame => frame.type === "stdout")
		.map(frame => frame.data ?? "")
		.join("");
}

const [templateHtml, shellHtml, templateJs] = await Promise.all(
	["template.html.txt", "shell.html", "template.js"].map(name =>
		Bun.file(new URL(`../../src/export/html/${name}`, import.meta.url)).text(),
	),
);

/** The HTML export viewer after template.js ran over a session payload. */
export interface RenderedViewer {
	document: Document;
	context: vm.Context;
}

/**
 * Runs the export viewer's template.js in a DOM over `entries`, as an exported HTML page would.
 * `immediateTimers` runs zero-delay timers (scrolling included) synchronously; otherwise timers never fire.
 */
export function renderExportViewer(
	entries: unknown[],
	leafId: string,
	{ subSessions, immediateTimers = false }: { subSessions?: unknown; immediateTimers?: boolean } = {},
): RenderedViewer {
	const { document, window } = parseHTML(templateHtml.replace("</body>", `${shellHtml}</body>`));
	const header = {
		type: "session",
		version: 3,
		id: "export-test",
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd: "/tmp",
	};
	document.getElementById("session-data")!.textContent = Buffer.from(
		JSON.stringify({ header, entries, leafId, subSessions }),
	).toBase64();
	Object.defineProperty(window, "location", {
		value: new URL("https://example.test/export.html"),
		configurable: true,
	});
	Object.defineProperty(window, "matchMedia", {
		value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
		configurable: true,
	});
	// linkedom's HTMLSelectElement.value is getter-only; template.js assigns it under 'use strict'.
	let themeValue = "auto";
	Object.defineProperty(document.getElementById("theme-select"), "value", {
		get: () => themeValue,
		set: next => {
			themeValue = String(next);
		},
		configurable: true,
	});
	const context = vm.createContext({
		window,
		document,
		ompMarkdown: { Marked },
		ompCompactionEntryLabel: (entry: Parameters<typeof compactionEntryLabel>[0]) =>
			compactionEntryLabel(entry, portableCompactionSymbols),
		ompConversationNodes: conversationNodes,
		hljs: { getLanguage: () => false, highlight: () => ({ value: "" }), highlightAuto: () => ({ value: "" }) },
		URL,
		URLSearchParams,
		TextDecoder,
		Uint8Array,
		atob,
		navigator: { clipboard: null },
		localStorage: { getItem: () => null, setItem() {} },
		setTimeout: (callback: () => void, delay = 0) => {
			if (immediateTimers && delay === 0) callback();
			return 0;
		},
		clearTimeout() {},
	});
	vm.runInContext(templateJs, context);
	return { document, context };
}

/** A session message entry at second `second` of the fixed export test day. */
export function messageEntry(id: string, parentId: string | null, message: Record<string, unknown>, second = 0) {
	const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
	return { type: "message", id, parentId, timestamp, message: { timestamp: second, ...message } };
}

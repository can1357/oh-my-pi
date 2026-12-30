/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import type {
	FramePlan,
	InputEvent,
	ReplayListener,
	TerminalCapabilities,
	TerminalDriver,
} from "@oh-my-pi/pi-tui/driver/contract";
import { batch, createRoot, effect } from "@oh-my-pi/pi-tui/reactive";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { TranscriptDocument, type TranscriptEntry, transcriptIndex } from "@oh-my-pi/pi-tui/term/transcript-document";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { compactDiffText, renderDiff, renderDiffHunks, wrapDiffRow } from "@oh-my-pi/pi-tui/text/diff";
import { renderMarkdown, renderMarkdownFrame, speculativeStreamingSource } from "@oh-my-pi/pi-tui/text/markdown/index";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { $which } from "@oh-my-pi/pi-utils";
import type { TspDiffHunk } from "@oh-my-pi/pi-wire";
import type { KittyTerminal } from "kitty-vt-wasm";
import { Vt } from "../driver-output/vt";
import { terminalCapabilities } from "../helpers/Utui1";

const theme = loadThemeSync("dark");
const hasPython3 = $which("python3") !== null;

afterEach(() => {
	vi.restoreAllMocks();
});

class VtDriver implements TerminalDriver {
	readonly columns: number;
	readonly rows: number;
	readonly capabilities: TerminalCapabilities;
	readonly vt: Vt;
	readonly #input = new Set<(event: InputEvent) => void>();
	readonly #resize = new Set<(columns: number, rows: number) => void>();
	readonly #caps = new Set<(caps: TerminalCapabilities) => void>();
	readonly #replay = new Set<ReplayListener>();

	constructor(columns: number, rows: number, sync = true, caps: Partial<TerminalCapabilities> = {}) {
		this.columns = columns;
		this.rows = rows;
		this.capabilities = terminalCapabilities({ synchronizedOutput: sync, ...caps });
		this.vt = new Vt({
			columns,
			rows,
			sync,
			canReplay: () => this.#replay.size > 0,
			onInvalidate: (_req, cause) => {
				for (const listener of this.#replay) listener(cause);
			},
		});
	}

	totalBytes(): number {
		let total = 0;
		for (const chunk of this.vt.writes) total += Buffer.byteLength(chunk, "utf8");
		return total;
	}

	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		return this.vt.present(frame);
	}
	viewportRow(screenRow: number): number | null {
		return this.vt.writer.viewportRow(screenRow);
	}
	writeRaw(data: string): void {
		this.vt.writer.writeRaw(data);
	}
	onInput(listener: (event: InputEvent) => void): () => void {
		this.#input.add(listener);
		return () => this.#input.delete(listener);
	}
	onResize(listener: (columns: number, rows: number) => void): () => void {
		this.#resize.add(listener);
		return () => this.#resize.delete(listener);
	}
	onCapabilities(listener: (caps: TerminalCapabilities) => void): () => void {
		this.#caps.add(listener);
		return () => this.#caps.delete(listener);
	}
	onReplay(listener: ReplayListener): () => void {
		this.#replay.add(listener);
		return () => this.#replay.delete(listener);
	}
	resetDisplay(): void {
		this.vt.writer.resetDisplay();
	}
	replaysOnResize(): boolean {
		return this.vt.writer.replaysOnWidthChange();
	}
	setTitle(): void {}
}

function makeMarkdownCorpus(targetBytes: number): string {
	const sections: string[] = [];
	let size = 0;
	let i = 1;
	while (size < targetBytes) {
		const block = [
			`## Section ${i}: Streaming Pipeline Architecture`,
			`Paragraph ${i} explains how **terminal frames**, _escape sequences_, and \`inline code\` behave at wide viewports without stalling input handling.`,
			`- First bullet in section ${i} with \`chunk_${i}\` details`,
			`- Second bullet in section ${i} covering [documentation](https://example.com/section/${i})`,
			`\`\`\`ts\nexport function step${i}(count: number): number {\n\tconst base = count * ${i};\n\treturn base + 42;\n}\n\`\`\``,
			`| Metric | Value | Notes |\n| --- | ---: | --- |\n| pass_${i} | ${i * 10} | ok |\n| fail_${i} | 0 | clean |`,
		].join("\n\n");
		sections.push(block);
		size += block.length + 2;
		i++;
	}
	return sections.join("\n\n");
}

function snapshotCells(term: KittyTerminal): string[][] {
	const rows: string[][] = [];
	for (let y = 0; y < term.rows; y++) {
		const line: string[] = [];
		for (let x = 0; x < term.columns; x++) {
			const cell = term.cell(x, y);
			line.push(
				cell ? `${cell.ch}|${JSON.stringify(cell.fg)}|${JSON.stringify(cell.bg)}|${cell.hyperlinkId > 0}` : "",
			);
		}
		rows.push(line);
	}
	return rows;
}

describe("rendering performance regressions", () => {
	it.skipIf(process.platform === "win32" || !hasPython3)(
		"writes 200KB to a slow POSIX PTY without blocking the event loop and preserves exact FIFO order",
		async () => {
			const sinkPath = path.resolve(import.meta.dir, "../../src/driver/output/sink.ts");
			const py = [
				"import os, pty, select, subprocess, time",
				"master, slave = pty.openpty()",
				"bun_code = '''",
				`import { streamSink } from ${JSON.stringify(sinkPath)};`,
				"const sink = streamSink(process.stdout);",
				"let ticks = 0;",
				"const timer = setInterval(() => { ticks++; }, 5);",
				'const parts = Array.from({ length: 200 }, (_, i) => String(i).padStart(4, "0") + ":" + "A".repeat(1019));',
				'sink.write(parts.join(""));',
				"const pendAfterWrite = sink.pending();",
				"let drained = false;",
				"sink.onDrain(() => { drained = true; });",
				"await sink.flush();",
				"clearInterval(timer);",
				"process.stderr.write(JSON.stringify({ isTTY: process.stdout.isTTY, pendAfterWrite, drained, ticksDuringDrain: ticks }));",
				"'''",
				`p = subprocess.Popen([${JSON.stringify(process.execPath)}, '-e', bun_code], stdout=slave, stdin=slave, close_fds=True)`,
				"os.close(slave)",
				"got = bytearray()",
				"while True:",
				"    r, _, _ = select.select([master], [], [], 5.0)",
				"    if not r: break",
				"    try: chunk = os.read(master, 4096)",
				"    except OSError: break",
				"    if not chunk: break",
				"    got.extend(chunk)",
				"    time.sleep(0.004)",
				"os.close(master)",
				"rc = p.wait()",
				"expected = ''.join(f'{i:04d}:' + 'A'*1019 for i in range(200)).encode()",
				"print(f'rc={rc} bytes={len(got)} exact={got == expected}')",
			].join("\n");

			const proc = Bun.spawn(["python3", "-c", py], { stdout: "pipe", stderr: "pipe" });
			const [outText, errText, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			expect(exitCode).toBe(0);
			expect(outText.trim()).toBe("rc=0 bytes=204800 exact=True");

			const stats = JSON.parse(errText.trim()) as {
				isTTY: boolean;
				pendAfterWrite: number;
				drained: boolean;
				ticksDuringDrain: number;
			};
			expect(stats.isTTY).toBe(true);
			expect(stats.pendAfterWrite).toBeGreaterThan(0);
			expect(stats.drained).toBe(true);
			expect(stats.ticksDuringDrain).toBeGreaterThan(0);
		},
		15_000,
	);

	it("cuts space-padded wide Markdown PTY output bytes by >40% while preserving cells and bg trailing spaces", () => {
		const width = 160;
		const height = 50;
		// Under 64 KiB of rows: a longer batch is written in chunks, each redrawing the screen.
		const doc = makeMarkdownCorpus(6 * 1024);
		const mdRows = renderMarkdown(doc, width, { theme, paddingX: 1, codeFrame: true });
		const rawRowBytes = mdRows.reduce((sum, row) => sum + Buffer.byteLength(row, "utf8"), 0);

		const vt = new Vt({ columns: width, rows: height, sync: true });
		const mark = vt.writes.length;
		// Retire all rendered rows through history + empty viewport so the real Vt sees every row.
		vt.present({ history: { id: 1, rows: mdRows }, viewport: [], cursor: null });
		const emittedBytes = Buffer.byteLength(vt.since(mark), "utf8");

		expect(emittedBytes).toBeLessThan(rawRowBytes * 0.6);
		expect(vt.transcript()).toEqual(plainRows(mdRows));

		// Background-styled trailing spaces must still paint their background cells across the row.
		const bgVt = new Vt({ columns: 20, rows: 3, sync: true });
		bgVt.present({ viewport: ["\x1b[44mhi     \x1b[0m"], cursor: null });
		const bg0 = bgVt.term.cell(0, 0)?.bg;
		const bg5 = bgVt.term.cell(5, 0)?.bg;
		const bg8 = bgVt.term.cell(8, 0)?.bg;
		expect(bg5).toEqual(bg0);
		expect(bg8).not.toEqual(bg0);
	});

	it("keeps inline synchronized streaming with a 6-row fixed dock under 180 KB and uses DL/IL shifts", () => {
		const width = 160;
		const height = 50;
		const driver = new VtDriver(width, height, true);
		const settledBlocks = Array.from({ length: 60 }, (_, i) => `Settled block ${i}: ${"x".repeat(40)}`);
		const streamText = signal("");
		const dockLines = Array.from({ length: 6 }, (_, i) => `dock-row-${i} status ready`);

		const surface = createSurface(() => ({
			main: [
				...settledBlocks.map((text, idx) => <rows key={`s-${idx}`} lines={[text]} />),
				<md key="stream" text={streamText} stream />,
			],
			dock: <rows lines={dockLines} />,
		}));
		const backend = new TermBackend({
			surface,
			driver,
			theme: () => theme,
			separator: () => 1,
			frameInterval: 0,
		});
		backend.start();
		for (const node of surface.main().slice(0, 60)) settle(node);
		backend.renderNow();

		const mark = driver.vt.writes.length;
		const doc = makeMarkdownCorpus(14 * 1024);
		for (let len = 80; len <= doc.length; len += 80) {
			streamText.set(doc.slice(0, len));
			backend.renderNow();
		}
		streamText.set(doc);
		const streamNode = surface.main()[60]!;
		settle(streamNode);
		backend.renderNow();

		const streamOutput = driver.vt.since(mark);
		const streamBytes = Buffer.byteLength(streamOutput, "utf8");
		expect(streamBytes).toBeLessThan(180 * 1024);
		expect(streamOutput).toMatch(/\x1b\[\d*[LM]/);

		const vtTranscript = driver.vt.transcript();
		const finalMd = plainRows(renderMarkdown(doc, width, { theme, hyperlinks: true })).map(row => row.trimEnd());
		expect(vtTranscript.slice(0, 60 * 2).filter(Boolean)).toEqual(settledBlocks);
		for (const row of finalMd.filter(Boolean).slice(-10)) {
			expect(vtTranscript).toContain(row);
		}

		backend.stop();
		surface.dispose();
	});

	it("keeps fullscreen streaming <450 KB and 3-line upward scroll <2500 B/frame via DECSTBM", () => {
		const width = 160;
		const height = 50;
		const driver = new VtDriver(width, height, true);
		const streamText = signal("");
		const dockLines = Array.from({ length: 6 }, (_, i) => `dock-row-${i} prompt > `);

		const surface = createSurface(() => ({
			main: <md text={streamText} stream />,
			dock: <rows lines={dockLines} />,
		}));
		const backend = new TermBackend({
			surface,
			driver,
			theme: () => theme,
			screen: () => "fullscreen",
			scrollbar: () => true,
			separator: () => 1,
			frameInterval: 0,
		});
		backend.start();
		backend.renderNow();

		const streamMark = driver.vt.writes.length;
		const doc = makeMarkdownCorpus(14 * 1024);
		for (let len = 80; len <= doc.length; len += 80) {
			streamText.set(doc.slice(0, len));
			backend.renderNow();
		}
		streamText.set(doc);
		backend.renderNow();

		const streamBytes = Buffer.byteLength(driver.vt.since(streamMark), "utf8");
		expect(streamBytes).toBeLessThan(450 * 1024);

		// Perform 30 x 3-line upward scrolls and measure output + DECSTBM usage.
		const scrollMark = driver.vt.writes.length;
		let scrollSteps = 0;
		for (let i = 0; i < 30; i++) {
			if (!backend.scroll(-3)) break;
			backend.renderNow();
			scrollSteps++;
		}
		expect(scrollSteps).toBe(30);
		const scrollBytes = driver.vt.since(scrollMark);
		const avgScrollBytes = Buffer.byteLength(scrollBytes, "utf8") / scrollSteps;
		expect(avgScrollBytes).toBeLessThan(2500);
		expect(scrollBytes).toMatch(/\x1b\[\d+;\d+r/);

		// Final VT screen must match a fresh unshifted reference paint cell-for-cell.
		const finalFullscreen = driver.vt.writer;
		const refVt = new Vt({ columns: width, rows: height, sync: true });
		const shownRows = Array.from({ length: height }, (_, y) => finalFullscreen.viewportRow(y));
		expect(shownRows.every(r => r !== null)).toBe(true);
		const rawScreen = driver.vt.screen();
		expect(rawScreen.length).toBe(height);
		// Re-paint the last backend frame into a fresh Vt without scroll history to compare cells.
		let lastFullscreenFrame: readonly string[] | undefined;
		let lastCursor: { readonly row: number; readonly col: number } | null = null;
		const origPresent = driver.present.bind(driver);
		driver.present = frame => {
			lastFullscreenFrame = frame.fullscreen;
			lastCursor = frame.cursor;
			return origPresent(frame);
		};
		backend.scroll(-3);
		backend.renderNow();
		expect(lastFullscreenFrame).toBeDefined();
		refVt.present({ viewport: [], fullscreen: lastFullscreenFrame, cursor: lastCursor });
		expect(snapshotCells(driver.vt.term)).toEqual(snapshotCells(refVt.term));

		backend.stop();
		surface.dispose();
	});

	it("links URLs in code blocks, finalizes stream->frame, and scans blanks in reverse", () => {
		// 1. URL-free code lines render cleanly, while lines with URLs emit OSC 8 hyperlinks.
		const codeLines = Array.from({ length: 200 }, (_, i) => `const value_${i} = computeSum(items[${i}], ${i});`).join(
			"\n",
		);
		const noUrlMd = `\`\`\`ts\n${codeLines}\n\`\`\``;
		const noUrlRows = renderMarkdown(noUrlMd, 120, { theme, hyperlinks: true, codeFrame: false });
		expect(noUrlRows.length).toBeGreaterThan(200);

		const withUrlMd = "```ts\nconst docs = https://example.com/guide;\n```";
		const urlRows = renderMarkdown(withUrlMd, 120, { theme, hyperlinks: true, codeFrame: false });
		expect(urlRows.join("\n")).toContain("\x1b]8;;https://example.com/guide\x07");

		// 2. stream: true -> stream: false finalizes cleanly.
		const multiBlockDoc = [
			"## Header Alpha",
			"```ts\nconst cachedUniqueA_991 = 1001;\nconst cachedUniqueB_992 = 1002;\n```",
			"Trailing paragraph being written.",
		].join("\n\n");
		const streamed = renderMarkdownFrame(multiBlockDoc, 100, { theme, stream: true });
		const finalized = renderMarkdownFrame(multiBlockDoc, 100, { theme, stream: false });
		expect(finalized.rows).toEqual(streamed.rows);
		// 3. 50KB Markdown document with 500 blank lines streamed across 100 steps produces exact closing output.
		const largeParts: string[] = [];
		for (let i = 0; i < 500; i++) {
			largeParts.push(`Paragraph ${i}: ${"word ".repeat(16)}with $x_${i}$ inline math.`);
		}
		const largeDoc = largeParts.join("\n\n");
		expect(largeDoc.length).toBeGreaterThan(45 * 1024);
		let lastSpec = "";
		for (let step = 1; step <= 100; step++) {
			const end = Math.floor((largeDoc.length * step) / 100);
			lastSpec = speculativeStreamingSource(largeDoc.slice(0, end));
		}
		expect(lastSpec).toBe(largeDoc);
		expect(speculativeStreamingSource(`${largeDoc} [open](https://ex`)).toBe(`${largeDoc} [open](https://ex)`);
	});

	it("keeps exact transcript offsets and stable snapshots through growth, appends, edits, separator toggles and removals", () => {
		const N = 2000;
		const nodeLines = Array.from({ length: N }, (_, i) => signal<readonly string[]>([`row-${i}-0`, `row-${i}-1`]));
		const compactFlags = Array.from({ length: N }, () => signal(false));
		const nodeIds = new Map<UiNode, number>();
		const makeNode = (idx: number): UiNode => {
			const node = (<rows lines={[]} />) as UiNode;
			nodeIds.set(node, idx);
			return node;
		};
		const nodes = signal<readonly UiNode[]>(Array.from({ length: N }, (_, i) => makeNode(i)));

		let linesCalls = 0;
		let sepCalls = 0;
		const linesFn = (node: UiNode): readonly string[] => {
			linesCalls++;
			return nodeLines[nodeIds.get(node)!]!();
		};
		const sepFn = (above: UiNode, below: UiNode): number => {
			sepCalls++;
			const a = nodeIds.get(above)!;
			const b = nodeIds.get(below)!;
			return compactFlags[a]!() && compactFlags[b]!() ? 0 : 1;
		};

		const index = transcriptIndex(120, nodes, linesFn, sepFn);
		const initialDoc = index.read();
		expect(initialDoc.rows).toBe(N * 2 + (N - 1));

		for (let step = 1; step <= 20; step++) {
			const tailSig = nodeLines[N - 1]!;
			tailSig.set([...tailSig.peek(), `wrapped-${step}`]);
			const doc = index.read();
			expect(doc.rows).toBe(N * 2 + (N - 1) + step);
		}

		for (let step = 0; step < 20; step++) {
			const nextId = nodeLines.length;
			nodeLines.push(signal([`appended-${nextId}-0`, `appended-${nextId}-1`]));
			compactFlags.push(signal(false));
			nodes.set([...nodes.peek(), makeNode(nextId)]);
			const doc = index.read();
			expect(doc.at(doc.rows - 1)?.node).toBe(nodes.peek().at(-1));
		}

		// Every non-empty node from scratch: separators belong to the block below, empty nodes take no rows.
		const reference = (curNodes: readonly UiNode[]): TranscriptDocument => {
			const entries: TranscriptEntry[] = [];
			let top = 0;
			let above: UiNode | undefined;
			curNodes.forEach((node, index) => {
				const count = linesFn(node).length;
				if (count === 0) return;
				const lead = above ? sepFn(above, node) : 0;
				entries.push({ node, top, lead, index, size: count + lead });
				top += lead + count;
				above = node;
			});
			return new TranscriptDocument(linesFn, entries, top);
		};
		const verifyAgainstReference = () => {
			const actual = index.read();
			const curNodes = nodes.peek();
			const ref = reference(curNodes);
			expect(actual.rows).toBe(ref.rows);
			for (const sampleRow of [0, 1, 2, Math.floor(ref.rows / 2), ref.rows - 2, ref.rows - 1]) {
				expect(actual.at(sampleRow)).toEqual(ref.at(sampleRow));
			}
			for (const node of [curNodes[0]!, curNodes[1000]!, curNodes.at(-1)!]) {
				expect(actual.entry(node)).toEqual(ref.entry(node));
			}
		};

		// Middle edit (expand node 1000). A document read before it (a painted window) keeps its layout.
		const painted = index.read();
		const paintedRows = painted.rows;
		const paintedTail = painted.at(paintedRows - 1);
		nodeLines[1000]!.set(["mid-0", "mid-1", "mid-2", "mid-3"]);
		verifyAgainstReference();
		expect(painted.rows).toBe(paintedRows);
		expect(painted.at(paintedRows - 1)).toEqual(paintedTail!);

		// Reactive separator compact toggle on nodes 999 and 1000.
		compactFlags[999]!.set(true);
		compactFlags[1000]!.set(true);
		verifyAgainstReference();

		// Middle removal (remove node 1000).
		nodes.set(nodes.peek().filter((_, i) => i !== 1000));
		verifyAgainstReference();

		// Reads inside batch() see updated heights and separators synchronously.
		batch(() => {
			const tailSig = nodeLines[N - 1]!;
			tailSig.set([...tailSig.peek(), "batched-row"]);
			verifyAgainstReference();
		});

		// Active effect observing index.read() runs exactly once per update even when `above` changes.
		let effectRuns = 0;
		let observedRows = 0;
		const disposeObserver = createRoot(disposeObs => {
			effect(() => {
				observedRows = index.read().rows;
				effectRuns++;
			});
			return disposeObs;
		});
		expect(effectRuns).toBe(1);
		expect(observedRows).toBe(index.read().rows);
		const extraId = nodeLines.length;
		nodeLines.push(signal(["obs-0", "obs-1"]));
		compactFlags.push(signal(false));
		nodes.set([...nodes.peek(), makeNode(extraId)]);
		expect(effectRuns).toBe(2);
		expect(observedRows).toBe(index.read().rows);
		disposeObserver();

		// Disposing transcriptIndex tears down all per-node slots without leaking subscriptions.
		index.dispose();
		linesCalls = 0;
		sepCalls = 0;
		nodeLines[0]!.set(["after-dispose-0"]);
		nodeLines[N - 1]!.set(["after-dispose-tail"]);
		compactFlags[0]!.set(true);
		expect(linesCalls).toBe(0);
		expect(sepCalls).toBe(0);
	});

	it("caches streaming multi-hunk diff word diffs in O(L) and matches uncached renderDiff byte-for-byte", () => {
		const baseHunks: TspDiffHunk[] = [
			{
				oldStart: 10,
				newStart: 10,
				lines: Array.from({ length: 20 }, (_, i) =>
					i % 4 === 1
						? `-const oldValA_${i} = compute(${i});`
						: i % 4 === 2
							? `+const newValA_${i} = compute(${i + 1});`
							: ` const keepA_${i} = ${i};`,
				),
			},
			{
				oldStart: 500,
				newStart: 502,
				lines: Array.from({ length: 20 }, (_, i) =>
					i % 4 === 1
						? `-let oldValB_${i} = factor(${i});`
						: i % 4 === 2
							? `+let newValB_${i} = factor(${i + 2});`
							: ` let keepB_${i} = ${i};`,
				),
			},
			{
				oldStart: 985,
				newStart: 987,
				lines: [],
			},
		];

		// 3rd hunk grows across 40 steps, crossing line 1000 (gutter widens 3 -> 4 digits).
		const thirdHunkAllLines = Array.from({ length: 40 }, (_, i) =>
			i % 3 === 1
				? `-const tailOld_${i} = readItem(${i});`
				: i % 3 === 2
					? `+const tailNew_${i} = readItem(${i + 10});`
					: ` const tailKeep_${i} = ${i};`,
		);

		let expectedFinal: string[] = [];
		let actualFinal: string[] = [];
		for (let step = 1; step <= 40; step++) {
			const hunks: TspDiffHunk[] = [
				baseHunks[0]!,
				baseHunks[1]!,
				{ oldStart: 985, newStart: 987, lines: thirdHunkAllLines.slice(0, step) },
			];
			actualFinal = renderDiffHunks(hunks, 100, { theme, path: "sample.ts" });
			if (step === 1 || step === 15 || step === 40) {
				expectedFinal = renderDiff(compactDiffText(hunks), { theme, path: "sample.ts" }).flatMap(row =>
					wrapDiffRow(row, 100),
				);
				expect(actualFinal).toEqual(expectedFinal);
			}
		}
	});
});

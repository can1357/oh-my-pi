/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Scenario benchmark covering all 6 terminal rendering performance bottlenecks.
 *
 * Usage: `bun run --cwd packages/tui bench:scenarios`
 */
import * as path from "node:path";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import type {
	FramePlan,
	InputEvent,
	ReplayListener,
	TerminalCapabilities,
	TerminalDriver,
} from "@oh-my-pi/pi-tui/driver/contract";
import { FrameWriter } from "@oh-my-pi/pi-tui/driver/output/writer";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { transcriptIndex } from "@oh-my-pi/pi-tui/term/transcript-document";
import { renderDiffHunks } from "@oh-my-pi/pi-tui/text/diff";
import { renderMarkdown, renderMarkdownFrame, speculativeStreamingSource } from "@oh-my-pi/pi-tui/text/markdown/index";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { $which } from "@oh-my-pi/pi-utils";
import type { TspDiffHunk } from "@oh-my-pi/pi-wire";

const theme = loadThemeSync("dark");
const W = 160;
const H = 50;

class CountingDriver implements TerminalDriver {
	readonly columns: number;
	readonly rows: number;
	readonly capabilities: TerminalCapabilities;
	readonly writer: FrameWriter;
	totalBytes = 0;
	frames = 0;
	maxFrameBytes = 0;
	readonly #replay = new Set<ReplayListener>();

	constructor(columns: number, rows: number, sync: boolean) {
		this.columns = columns;
		this.rows = rows;
		this.capabilities = {
			truecolor: true,
			colors: 16_777_216,
			synchronizedOutput: sync,
			hyperlinks: true,
			images: null,
			kittyKeyboard: false,
			bracketedPaste: true,
			background: null,
			dark: true,
			cell: null,
			multiplexer: null,
			textSizing: false,
			tsp: false,
			emoji: { vs16Wide: false, bareFits: false },
			styledUnderlines: false,
			italics: true,
		};
		this.writer = new FrameWriter({
			columns,
			rows,
			synchronizedOutput: () => sync,
			multiplexer: () => false,
			canReplay: () => this.#replay.size > 0,
			onInvalidate: (_req, cause) => {
				for (const listener of this.#replay) listener(cause);
			},
			sink: {
				write: data => {
					const bytes = Buffer.byteLength(data, "utf8");
					this.totalBytes += bytes;
					this.frames++;
					if (bytes > this.maxFrameBytes) this.maxFrameBytes = bytes;
				},
				flush: async () => {},
			},
		});
		this.writer.start({ row: 0, col: 0 });
	}

	resetCounters(): void {
		this.totalBytes = 0;
		this.frames = 0;
		this.maxFrameBytes = 0;
	}

	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		return this.writer.present(frame);
	}
	viewportRow(screenRow: number): number | null {
		return this.vtRow(screenRow);
	}
	vtRow(screenRow: number): number | null {
		return this.writer.viewportRow(screenRow);
	}
	writeRaw(data: string): void {
		this.writer.writeRaw(data);
	}
	onInput(_listener: (event: InputEvent) => void): () => void {
		return () => {};
	}
	onResize(): () => void {
		return () => {};
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(listener: ReplayListener): () => void {
		this.#replay.add(listener);
		return () => this.#replay.delete(listener);
	}
	resetDisplay(): void {
		this.writer.resetDisplay();
	}
	setTitle(): void {}
}

function makeMarkdownCorpus(targetBytes: number): string {
	const sections: string[] = [];
	let size = 0;
	let i = 1;
	while (size < targetBytes) {
		const block = [
			`## Section ${i}: Rendering Engine`,
			`Paragraph ${i} discusses **terminal output**, _scrolling_, and \`inline code\` across wide ${W}-column layouts.`,
			`- First bullet ${i} with \`item_${i}\``,
			`- Second bullet ${i} with [link](https://example.com/${i})`,
			`\`\`\`ts\nexport function fn${i}(n: number): number {\n\treturn n * ${i} + 1;\n}\n\`\`\``,
			`| Col | Val |\n| --- | ---: |\n| a_${i} | ${i} |\n| b_${i} | ${i * 2} |`,
		].join("\n\n");
		sections.push(block);
		size += block.length + 2;
		i++;
	}
	return sections.join("\n\n");
}

function median(xs: number[]): number {
	const sorted = [...xs].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

// 1. Slow-drain POSIX PTY backpressure
let ptyResult: Record<string, unknown> = { skipped: true };
if (process.platform !== "win32" && $which("python3") !== null) {
	const sinkPath = path.resolve(import.meta.dir, "../src/driver/output/sink.ts");
	const py = [
		"import os, pty, select, subprocess, time",
		"master, slave = pty.openpty()",
		"bun_code = '''",
		`import { streamSink } from ${JSON.stringify(sinkPath)};`,
		"const sink = streamSink(process.stdout);",
		"let ticks = 0;",
		"const timer = setInterval(() => { ticks++; }, 20);",
		"const t0 = performance.now();",
		'sink.write("A".repeat(200 * 1024));',
		"const writeMs = performance.now() - t0;",
		"await sink.flush();",
		"clearInterval(timer);",
		"const totalMs = performance.now() - t0;",
		"process.stderr.write(JSON.stringify({ writeMs: Number(writeMs.toFixed(2)), totalMs: Number(totalMs.toFixed(1)), ticksDuringDrain: ticks }));",
		"'''",
		`p = subprocess.Popen([${JSON.stringify(process.execPath)}, '-e', bun_code], stdout=slave, stdin=slave, close_fds=True)`,
		"os.close(slave)",
		"while True:",
		"    r, _, _ = select.select([master], [], [], 5.0)",
		"    if not r: break",
		"    try: chunk = os.read(master, 4096)",
		"    except OSError: break",
		"    if not chunk: break",
		"    time.sleep(0.006)",
		"os.close(master)",
		"p.wait()",
	].join("\n");
	const proc = Bun.spawn(["python3", "-c", py], { stdout: "pipe", stderr: "pipe" });
	const errText = await new Response(proc.stderr).text();
	await proc.exited;
	try {
		ptyResult = JSON.parse(errText.trim()) as Record<string, unknown>;
	} catch {
		ptyResult = { error: errText.trim() };
	}
}

// 2. Wide Markdown trailing-space byte reduction
const doc14k = makeMarkdownCorpus(14 * 1024);
const mdRows = renderMarkdown(doc14k, W, { theme, paddingX: 1, codeFrame: true });
const rawMdBytes = mdRows.reduce((sum, r) => sum + Buffer.byteLength(r, "utf8"), 0);
const spaceDriver = new CountingDriver(W, H, true);
spaceDriver.present({ history: { id: 1, rows: mdRows }, viewport: [], cursor: null });
const emittedMdBytes = spaceDriver.totalBytes;

// 3. Inline streaming with 6-row fixed dock (sync vs nosync)
function runInlineStream(sync: boolean) {
	const driver = new CountingDriver(W, H, sync);
	const settledBlocks = Array.from({ length: 60 }, (_, i) => `Settled block ${i}: ${"x".repeat(40)}`);
	const streamText = signal("");
	const dockLines = Array.from({ length: 6 }, (_, i) => `dock-${i} ready`);
	const surface = createSurface(() => ({
		main: [
			...settledBlocks.map((t, i) => <rows key={`s-${i}`} lines={[t]} />),
			<md key="stream" text={streamText} stream />,
		],
		dock: <rows lines={dockLines} />,
	}));
	const backend = new TermBackend({ surface, driver, theme: () => theme, separator: () => 1, frameInterval: 0 });
	backend.start();
	for (const node of surface.main().slice(0, 60)) settle(node);
	backend.renderNow();
	driver.resetCounters();
	const t0 = performance.now();
	for (let len = 80; len <= doc14k.length; len += 80) {
		streamText.set(doc14k.slice(0, len));
		backend.renderNow();
	}
	const wallMs = performance.now() - t0;
	const out = {
		kb: Number((driver.totalBytes / 1024).toFixed(1)),
		avgBytes: Math.round(driver.totalBytes / Math.max(1, driver.frames)),
		maxBytes: driver.maxFrameBytes,
		wallMs: Number(wallMs.toFixed(1)),
	};
	backend.stop();
	surface.dispose();
	return out;
}

const inlineSync = runInlineStream(true);
const inlineNosync = runInlineStream(false);

// 4. Fullscreen streaming & 30 x 3-line upward scrolls
function runFullscreen() {
	const driver = new CountingDriver(W, H, true);
	const streamText = signal("");
	const dockLines = Array.from({ length: 6 }, (_, i) => `dock-${i} ready`);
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
	driver.resetCounters();
	const tStream = performance.now();
	for (let len = 80; len <= doc14k.length; len += 80) {
		streamText.set(doc14k.slice(0, len));
		backend.renderNow();
	}
	const streamMs = performance.now() - tStream;
	const streamKb = Number((driver.totalBytes / 1024).toFixed(1));

	driver.resetCounters();
	const tScroll = performance.now();
	let steps = 0;
	for (let i = 0; i < 30; i++) {
		if (!backend.scroll(-3)) break;
		backend.renderNow();
		steps++;
	}
	const scrollMs = performance.now() - tScroll;
	const avgScrollBytes = Math.round(driver.totalBytes / Math.max(1, steps));
	backend.stop();
	surface.dispose();
	return {
		streamKb,
		streamMs: Number(streamMs.toFixed(1)),
		avgScrollBytes,
		scrollMs: Number(scrollMs.toFixed(1)),
	};
}
const fullscreen = runFullscreen();

// 5. Markdown CPU hot paths
const timeLinks = (hyperlinks: boolean): number => {
	const samples: number[] = [];
	for (let i = -3; i < 15; i++) {
		const code = `\`\`\`ts\n${Array.from({ length: 200 }, (_, line) => `const x_${hyperlinks ? "t" : "f"}_${i}_${line} = fn(${line});`).join("\n")}\n\`\`\``;
		const t0 = performance.now();
		renderMarkdown(code, 120, { theme, hyperlinks, codeFrame: false });
		if (i >= 0) samples.push(performance.now() - t0);
	}
	return Number(median(samples).toFixed(3));
};
const linksFalseMs = timeLinks(false);
const linksTrueMs = timeLinks(true);

const doc20k = makeMarkdownCorpus(20 * 1024);
const tCold = performance.now();
renderMarkdownFrame(`${doc20k}\n\n<!-- cold -->`, W, { theme, stream: false });
const cold20kMs = Number((performance.now() - tCold).toFixed(2));
const streamToFinalDoc = `${doc20k}\n\n<!-- stream-to-final -->`;
renderMarkdownFrame(streamToFinalDoc, W, { theme, stream: true });
const tFinal = performance.now();
renderMarkdownFrame(streamToFinalDoc, W, { theme, stream: false });
const warmFinal20kMs = Number((performance.now() - tFinal).toFixed(2));

const doc50k = Array.from({ length: 500 }, (_, i) => `Paragraph ${i}: ${"word ".repeat(16)}`).join("\n\n");
const tSpec = performance.now();
for (let s = 1; s <= 100; s++) speculativeStreamingSource(doc50k.slice(0, Math.floor((doc50k.length * s) / 100)));
const spec50kMs = Number((performance.now() - tSpec).toFixed(2));

// 6a. TranscriptDocument N=2000
const N = 2000;
const nodeLines = Array.from({ length: N }, (_, i) => signal<readonly string[]>([`row-${i}-0`, `row-${i}-1`]));
const nodeIds = new Map<UiNode, number>();
const makeNode = (idx: number): UiNode => {
	const n = (<rows lines={[]} />) as UiNode;
	nodeIds.set(n, idx);
	return n;
};
const nodes = signal<readonly UiNode[]>(Array.from({ length: N }, (_, i) => makeNode(i)));
const idx = transcriptIndex(
	120,
	nodes,
	node => nodeLines[nodeIds.get(node)!]!(),
	() => 1,
);
idx.read();
const tWrap = performance.now();
for (let i = 0; i < 100; i++) {
	const tail = nodeLines[N - 1]!;
	tail.set([...tail.peek(), `w-${i}`]);
	idx.read();
}
const wraps100Ms = Number((performance.now() - tWrap).toFixed(2));

const tAppend = performance.now();
for (let i = 0; i < 50; i++) {
	const nextId = nodeLines.length;
	nodeLines.push(signal([`a-${nextId}`]));
	nodes.set([...nodes.peek(), makeNode(nextId)]);
	idx.read();
}
const appends50Ms = Number((performance.now() - tAppend).toFixed(2));
idx.dispose();

// 6b. renderDiffHunks 120-line multi-hunk TS diff 40-step stream
const diffHunksBase: TspDiffHunk[] = [
	{
		oldStart: 10,
		newStart: 10,
		lines: Array.from({ length: 40 }, (_, i) =>
			i % 4 === 1
				? `-const a_${i} = old(${i});`
				: i % 4 === 2
					? `+const a_${i} = updated(${i});`
					: ` const keep_${i} = ${i};`,
		),
	},
	{
		oldStart: 200,
		newStart: 202,
		lines: Array.from({ length: 40 }, (_, i) =>
			i % 4 === 1
				? `-let b_${i} = prev(${i});`
				: i % 4 === 2
					? `+let b_${i} = next(${i});`
					: ` let keepB_${i} = ${i};`,
		),
	},
];
const tailHunkLines = Array.from({ length: 40 }, (_, i) =>
	i % 3 === 1 ? `-return c_${i};` : i % 3 === 2 ? `+return c_${i} + 1;` : ` const c_${i} = ${i};`,
);
const tDiff = performance.now();
for (let step = 1; step <= 40; step++) {
	renderDiffHunks([...diffHunksBase, { oldStart: 500, newStart: 505, lines: tailHunkLines.slice(0, step) }], 100, {
		theme,
		path: "file.ts",
	});
}
const diff40StepsMs = Number((performance.now() - tDiff).toFixed(2));

console.log(
	JSON.stringify(
		{
			pty200kSlowDrain: ptyResult,
			wideMdTrim: {
				rawBytes: rawMdBytes,
				emittedBytes: emittedMdBytes,
				ratioPct: Number(((emittedMdBytes / rawMdBytes) * 100).toFixed(1)),
			},
			inlineSync,
			inlineNosync,
			fullscreen,
			markdownCpu: {
				ts200LinksFalseMs: linksFalseMs,
				ts200LinksTrueMs: linksTrueMs,
				cold20kMs,
				warmFinal20kMs,
				spec50k100StepsMs: spec50kMs,
			},
			transcriptDocN2000: {
				wraps100Ms,
				appends50Ms,
			},
			diff120Lines40StepsMs: diff40StepsMs,
		},
		null,
		2,
	),
);

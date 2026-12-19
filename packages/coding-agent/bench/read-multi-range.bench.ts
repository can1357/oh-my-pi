import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { RANGE_LEADING_CONTEXT_LINES, READ_CHUNK_SIZE } from "@oh-my-pi/pi-coding-agent/tools/read-format";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession, textOutput } from "../test/helpers/Ucodingagen26";

/** Run only in an isolated process. Count positional reads of this fixture, excluding native snapshot hashing. */
export async function observeFileReads<T>(
	file: string,
	run: () => Promise<T>,
	onWindow?: (handle: fs.FileHandle) => Promise<void>,
) {
	const probe = await fs.open(file, "r");
	const prototype: { read(...args: unknown[]): Promise<{ bytesRead: number }> } = Object.getPrototypeOf(probe);
	const identity = await probe.stat();
	await probe.close();
	const { read } = prototype;
	const handles = new WeakMap<fs.FileHandle, boolean>();
	const starts: number[] = [];
	const buffers = new Set<Buffer>();
	let bytes = 0;
	let reads = 0;
	let opens = 0;
	prototype.read = async function (this: fs.FileHandle, ...args: unknown[]) {
		const result = await read.apply(this, args);
		if (!handles.has(this)) {
			const stat = await this.stat();
			const matches = stat.dev === identity.dev && stat.ino === identity.ino;
			handles.set(this, matches);
			if (matches) {
				opens++;
				const [buffer, , length, position] = args;
				if (Buffer.isBuffer(buffer) && length === READ_CHUNK_SIZE && typeof position === "number") {
					starts.push(position);
					buffers.add(buffer);
					await onWindow?.(this);
				}
			}
		}
		if (handles.get(this)) {
			bytes += result.bytesRead;
			reads++;
		}
		return result;
	};
	try {
		const result = await run();
		return { result, bytes, reads, opens, starts, buffers: buffers.size };
	} finally {
		prototype.read = read;
	}
}

const ROW_BYTES = 64;

async function benchmark() {
	await using tmp = await TempDir.create("read-multi-range-");
	const cwd = await fs.realpath(tmp.path());
	const session = path.join(cwd, "session");
	const rows = Array.from({ length: 80_000 }, (_, i) => `${String(i + 1).padEnd(ROW_BYTES - 1, "x")}\n`).join("");
	const plain = path.join(cwd, "rows.txt");
	const spill = path.join(session, "local", "0.log");
	const small = path.join(cwd, "small.txt");
	await Bun.write(plain, rows);
	await Bun.write(spill, rows);
	await Bun.write(small, rows.slice(0, 1024 * ROW_BYTES));
	const cases = [];
	for (const count of [1, 4, 8, 16]) {
		const lines = Array.from({ length: count }, (_, i) => 70_000 + i * 512);
		cases.push({ file: plain, target: "rows.txt", lines }, { file: spill, target: "local://0.log:raw", lines });
	}
	cases.push({ file: small, target: "small.txt", lines: [100, 300, 500, 700] });
	const reader = () =>
		new ReadTool(
			fileToolSession(cwd, {
				settings: Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false }),
				getArtifactsDir: () => session,
			}),
		);
	console.log("target ranges median_ms min_ms max_ms bytes reads opens skipped_rows buffers checksum");
	for (const { file, target, lines } of cases) {
		const params = { path: `${target}:${lines.join(",")}` };
		const warm = await reader().execute("read", params);
		const output = textOutput(warm);
		for (const line of lines) {
			if (!output.includes(`${line}x`)) throw new Error(`Missing line ${line} in ${params.path}`);
		}
		const checksum = Bun.hash(JSON.stringify([warm.content, warm.details?.notes]));
		const run = async () => {
			const tool = reader();
			const start = performance.now();
			const result = await tool.execute("read", params);
			const elapsed = performance.now() - start;
			if (Bun.hash(JSON.stringify([result.content, result.details?.notes])) !== checksum) {
				throw new Error(`Output changed for ${params.path}`);
			}
			return elapsed;
		};
		const times = [];
		for (let i = 0; i < 7; i++) times.push(await run());
		times.sort((a, b) => a - b);
		const { bytes, reads, opens, starts, buffers } = await observeFileReads(file, run);
		if (file !== small && starts.length !== lines.length) throw new Error(`Missed a scan of ${params.path}`);
		const context = file === plain && lines.length === 1 ? RANGE_LEADING_CONTEXT_LINES : 0;
		const skipped = starts.reduce((sum, offset, i) => sum + lines[i] - 1 - offset / ROW_BYTES, 0) - context;
		console.log(
			target,
			lines.length,
			...[times[3], times[0], times[6]].map(t => t.toFixed(3)),
			bytes,
			reads,
			opens,
			skipped,
			buffers,
			checksum.toString(16),
		);
	}
}

if (import.meta.main) await benchmark();

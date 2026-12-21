import { describe, expect, it } from "bun:test";
import { Terminal as VirtualTerminal } from "@oh-my-pi/pi-utils/vterm";

const COLS = 64;
const ROWS = 30;
const URL = "https://km.sankuai.com/collabpage/2804645120";

function sgrMouse(buttonCode: number, col0: number, row0: number, release = false): string {
	return `\x1b[<${buttonCode};${col0 + 1};${row0 + 1}${release ? "m" : "M"}`;
}

function screenLines(vt: VirtualTerminal): string[] {
	const buf = vt.buffer.active;
	return Array.from({ length: ROWS }, (_, r) => buf.getLine(r)?.translateToString(true) ?? "");
}

function inverseCellsOnRow(vt: VirtualTerminal, row: number): string {
	const line = vt.buffer.active.getLine(row);
	if (!line) return "";
	let out = "";
	for (let col = 0; col < COLS; col++) {
		const cell = line.getCell(col);
		if (!cell || cell.getWidth() === 0) continue;
		if (cell.isInverse()) out += cell.getChars();
	}
	return out;
}

function cellColOf(vt: VirtualTerminal, row: number, needle: string, last = false): number {
	const line = vt.buffer.active.getLine(row);
	if (!line) throw new Error(`missing row ${row}`);
	const text = line.translateToString(true);
	const idx = text.indexOf(needle);
	if (idx < 0) throw new Error(`"${needle}" not found in "${text}"`);
	const targetOffset = last ? idx + needle.length - 1 : idx;
	let offset = 0;
	for (let col = 0; col < COLS; col++) {
		const cell = line.getCell(col);
		if (!cell || cell.getWidth() === 0) continue;
		const chars = cell.getChars() || " ";
		if (targetOffset >= offset && targetOffset < offset + chars.length) return col;
		offset += chars.length;
	}
	throw new Error(`column for "${needle}" not found in "${text}"`);
}

function decodeOsc52(raw: string): string[] {
	const matches: string[] = [];
	const re = /\x1b\]52;c;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/g;
	for (const match of raw.matchAll(re)) {
		matches.push(Buffer.from(match[1]!, "base64").toString("utf8"));
	}
	return matches;
}

async function waitUntil(
	predicate: () => boolean,
	timeoutMs = 8000,
	label = "condition",
	diag?: () => string,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error(`Timed out waiting for ${label}${diag ? `\n${diag()}` : ""}`);
}

describe.skipIf(process.platform === "win32")("fullscreen selection real Linux PTY e2e", () => {
	it("verifies SGR single-cell URL drag, multi-row TSV drag, and wrapped paragraph drag over a real PTY with OSC 52", async () => {
		const vt = new VirtualTerminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
		const decoder = new TextDecoder();
		let rawOutput = "";
		let answeredDa1 = 0;
		let answeredDsr = 0;
		let writeQueue = Promise.resolve();

		await using terminal = new Bun.Terminal({
			cols: COLS,
			rows: ROWS,
			data(tty, data) {
				const chunk = decoder.decode(data, { stream: true });
				rawOutput += chunk;
				writeQueue = writeQueue.then(() => {
					const written = Promise.withResolvers<void>();
					vt.write(chunk, () => written.resolve());
					return written.promise;
				});
				const da1Queries = rawOutput.split("\x1b[c").length - 1;
				while (answeredDa1 < da1Queries) {
					answeredDa1++;
					tty.write("\x1b[?62c");
				}
				const dsrQueries = rawOutput.split("\x1b[6n").length - 1;
				while (answeredDsr < dsrQueries) {
					answeredDsr++;
					tty.write(answeredDsr === 2 ? "\x1b[1;3R" : "\x1b[1;1R");
				}
			},
		});

		const proc = Bun.spawn([process.execPath, `${import.meta.dir}/fixtures/fullscreen-selection-pty-app.tsx`], {
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				TERM: "xterm-256color",
				COLORTERM: "truecolor",
			},
			terminal,
			timeout: 20_000,
		});

		try {
			await waitUntil(
				() => {
					const lines = screenLines(vt);
					return (
						lines.some(l => l.includes("Name")) &&
						lines.some(l => l.includes("cleanly")) &&
						lines.some(l => l.includes("$ echo")) &&
						rawOutput.includes("\x1b[?1006h")
					);
				},
				8000,
				"initial fullscreen table render",
				() => `raw=${JSON.stringify(rawOutput.slice(0, 600))}\nscreen=${JSON.stringify(screenLines(vt))}`,
			);
			await writeQueue;

			const lines = screenLines(vt);
			const urlTop = lines.findIndex((l, i) => i > 2 && l.includes("https://"));
			const urlBot = lines.findIndex((l, i) => i > urlTop && l.includes("5120"));
			expect(urlTop).toBeGreaterThan(2);
			expect(urlBot).toBeGreaterThan(urlTop);

			// 1. Single-cell SGR drag on wrapped URL: highlight strictly inside cell, zero borders/neighbors, seamless OSC 52 copy.
			const urlStartCol = cellColOf(vt, urlTop, "https://");
			const urlEndCol = cellColOf(vt, urlBot, "5120", true);
			terminal.write(sgrMouse(0, urlStartCol, urlTop, false));
			terminal.write(sgrMouse(32, urlEndCol, urlBot, false));
			await waitUntil(
				() => {
					let inv = "";
					for (let r = urlTop; r <= urlBot; r++) inv += inverseCellsOnRow(vt, r);
					return inv === URL;
				},
				5000,
				"single-cell inverse highlight",
			);
			for (let r = 0; r < ROWS; r++) {
				const inv = inverseCellsOnRow(vt, r);
				if (r < urlTop || r > urlBot) expect(inv).toBe("");
				else {
					expect(inv).not.toMatch(/[│─┌┐└┘├┤┬┴┼]/);
					expect(inv).not.toContain("Doc");
					expect(inv).not.toContain("中文");
				}
			}
			terminal.write(sgrMouse(0, urlEndCol, urlBot, true));
			await waitUntil(() => decodeOsc52(rawOutput).length >= 1, 5000, "OSC 52 single-cell URL copy");
			expect(decodeOsc52(rawOutput).at(-1)).toBe(URL);

			// 2. Multi-row table SGR drag: border rows/columns excluded from highlight, clean TSV copied via OSC 52.
			const headerRow = lines.findIndex(l => l.includes("Name") && l.includes("Link"));
			const okRow = lines.findIndex(l => l.includes("Ref") && l.includes("ok"));
			const headerCol = cellColOf(vt, headerRow, "Name");
			const okCol = cellColOf(vt, okRow, "ok", true);
			const beforeCount = decodeOsc52(rawOutput).length;
			terminal.write(sgrMouse(0, headerCol, headerRow, false));
			terminal.write(sgrMouse(32, okCol, okRow, false));
			await waitUntil(
				() => inverseCellsOnRow(vt, headerRow).includes("Name") && inverseCellsOnRow(vt, okRow).includes("ok"),
				5000,
				"multi-row table inverse highlight",
			);
			for (let r = headerRow; r <= okRow; r++) {
				const inv = inverseCellsOnRow(vt, r);
				expect(inv).not.toMatch(/[│─┌┐└┘├┤┬┴┼]/);
				if (lines[r]!.includes("┼")) expect(inv).toBe("");
			}
			terminal.write(sgrMouse(0, okCol, okRow, true));
			await waitUntil(() => decodeOsc52(rawOutput).length > beforeCount, 5000, "OSC 52 table TSV copy");
			expect(decodeOsc52(rawOutput).at(-1)).toBe(
				`Name\tLink\tNote\nDoc\t${URL}\t中文说明会折行显示\nRef\tEnglish words wrap cleanly\tok`,
			);

			// 3. Wrapped paragraph SGR drag: seamless restoration without stray newlines.
			const paraTop = lines.findIndex(l => l.includes("Paragraph with"));
			const paraBot = lines.findIndex((l, i) => i >= paraTop && l.includes("cleanly."));
			const paraStartCol = cellColOf(vt, paraTop, "Paragraph");
			const paraEndCol = cellColOf(vt, paraBot, "cleanly.", true);
			const beforePara = decodeOsc52(rawOutput).length;
			terminal.write(sgrMouse(0, paraStartCol, paraTop, false));
			terminal.write(sgrMouse(32, paraEndCol, paraBot, false));
			terminal.write(sgrMouse(0, paraEndCol, paraBot, true));
			await waitUntil(() => decodeOsc52(rawOutput).length > beforePara, 5000, "OSC 52 paragraph copy");
			expect(decodeOsc52(rawOutput).at(-1)).toBe(`Paragraph with ${URL} and 中文内容 wrapped cleanly.`);

			// 4. SGR drag across margin:true collapsed omp.tool.bash mounted through real Transcript / omp.block.
			const bashCmdRow = lines.findIndex(l => l.includes("$ echo"));
			const bashOutEnd = lines.findIndex((l, i) => i > bashCmdRow && l.includes("end"));
			expect(bashCmdRow).toBeGreaterThan(okRow);
			expect(bashOutEnd).toBeGreaterThan(bashCmdRow);
			const beforeBash = decodeOsc52(rawOutput).length;
			terminal.write(sgrMouse(0, 0, bashCmdRow, false));
			terminal.write(sgrMouse(32, COLS - 1, bashOutEnd, false));
			await waitUntil(
				() =>
					inverseCellsOnRow(vt, bashCmdRow).includes("$ echo") &&
					inverseCellsOnRow(vt, bashOutEnd).includes("end"),
				5000,
				"bash tool inverse highlight",
			);
			for (let r = bashCmdRow; r <= bashOutEnd; r++) {
				expect(inverseCellsOnRow(vt, r)).not.toMatch(/[│─╭╮╰╯├┤]/);
			}
			terminal.write(sgrMouse(0, COLS - 1, bashOutEnd, true));
			await waitUntil(() => decodeOsc52(rawOutput).length > beforeBash, 5000, "OSC 52 bash tool copy");
			expect(decodeOsc52(rawOutput).at(-1)).toBe(`$ echo ${URL}\npty bash wrapped line ${URL} end`);

			terminal.write("q");
			expect(await proc.exited).toBe(0);
		} finally {
			vt.dispose();
		}
	}, 20_000);
});

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { KittyTerminal, loadModuleSync } from "kitty-vt-wasm";

const kittyModule = loadModuleSync(Bun.resolveSync("kitty-vt-wasm/kitty-vt.wasm", import.meta.dir));
const CHILD_FIXTURE = path.resolve(import.meta.dir, "../../fixtures/fullscreen-fold-pty-child.ts");

function sgrClick(row: number, col: number): string {
	return `\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`;
}

async function waitFor(predicate: () => boolean, describeState: () => string, timeoutMs = 8_000): Promise<void> {
	const deadline = Bun.nanoseconds() / 1e6 + timeoutMs;
	while (!predicate()) {
		if (Bun.nanoseconds() / 1e6 > deadline) {
			throw new Error(`Timed out waiting for PTY condition; state:\n${describeState()}`);
		}
		await Bun.sleep(15);
	}
}

describe("fullscreen transcript real Linux PTY multi-click and fold hotzones", () => {
	it.skipIf(process.platform === "win32")(
		"allows double-click word and triple-click line selection while folding only on structured prefixes/headers",
		async () => {
			const engine = KittyTerminal.createSync({ columns: 90, rows: 45, scrollback: 200, wasm: kittyModule });
			const decoder = new TextDecoder();
			const copied: string[] = [];
			let rawStream = "";
			let oscBuffer = "";
			let repliedDa1 = false;

			const proc = Bun.spawn([process.execPath, CHILD_FIXTURE], {
				env: {
					...process.env,
					COLORTERM: "truecolor",
					TERM: "xterm-kitty",
					SSH_TTY: "/dev/pts/0",
				},
				stderr: "pipe",
				terminal: {
					cols: 90,
					rows: 45,
					data(terminal, chunk) {
						engine.write(chunk);
						const text = decoder.decode(chunk, { stream: true });
						rawStream += text;
						oscBuffer += text;
						if (!repliedDa1 && rawStream.includes("\x1b[c")) {
							repliedDa1 = true;
							terminal.write("\x1b[?62;c");
						}
						const oscPattern = /\x1b\]52;c;([A-Za-z0-9+/=]+)(?:\x07|\x1b\\)/g;
						let lastEnd = 0;
						for (const match of oscBuffer.matchAll(oscPattern)) {
							copied.push(Buffer.from(match[1]!, "base64").toString("utf8"));
							lastEnd = (match.index ?? 0) + match[0].length;
						}
						if (lastEnd > 0) {
							oscBuffer = oscBuffer.slice(lastEnd);
						} else if (oscBuffer.length > 16_384) {
							oscBuffer = oscBuffer.slice(-4_096);
						}
					},
				},
			});

			const screen = (): string[] => {
				const lines: string[] = [];
				for (let y = 0; y < engine.rows; y++) lines.push(engine.line(y).trimEnd());
				while (lines.length > 0 && lines.at(-1) === "") lines.pop();
				return lines;
			};

			try {
				await waitFor(
					() =>
						rawStream.includes("\x1b[?1006h") &&
						screen().some(line => line.includes("first thought line one")) &&
						screen().some(line => line.includes("seq 0 23")) &&
						screen().some(line => line.includes("Read src/a.ts")),
					() => screen().join("\n"),
				);

				// 1. Default-expanded thinking shows `▾ Thought for 4s` header above prose; multi-click on prose copies via OSC 52 without collapsing.
				const thoughtHeaderRow = screen().findIndex(line => line.includes("Thought for 4s"));
				const thoughtBodyRow = screen().findIndex(line => line.includes("first thought line one"));
				expect(thoughtHeaderRow).toBeGreaterThanOrEqual(0);
				expect(thoughtBodyRow).toBe(thoughtHeaderRow + 1);
				const thoughtWordCol = screen()[thoughtBodyRow]!.indexOf("thought") + 1;

				proc.terminal!.write(sgrClick(thoughtBodyRow, thoughtWordCol));
				proc.terminal!.write(sgrClick(thoughtBodyRow, thoughtWordCol));
				await waitFor(
					() => copied.at(-1) === "thought",
					() => `copied=${JSON.stringify(copied)}`,
				);
				expect(screen().some(line => line.includes("first thought line one"))).toBe(true);

				proc.terminal!.write(sgrClick(thoughtBodyRow, thoughtWordCol));
				await waitFor(
					() => (copied.at(-1) ?? "").includes("first thought line one"),
					() => `copied=${JSON.stringify(copied)}`,
				);
				expect(screen().some(line => line.includes("first thought line one"))).toBe(true);

				// First click clears the active triple-click selection without folding; clean click on the header folds.
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(thoughtHeaderRow, 4));
				await Bun.sleep(100);
				expect(screen().some(line => line.includes("first thought line one"))).toBe(true);
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(thoughtHeaderRow, 4));
				await waitFor(
					() => !screen().some(line => line.includes("first thought line one")),
					() => screen().join("\n"),
				);
				expect(screen().some(line => line.includes("Thought for 4s"))).toBe(true);

				// 2. Bash command row (`seq 0 23`): multi-click on command text selects without expanding; clicking `│` prefix expands.
				const bashRow = screen().findIndex(line => line.includes("seq 0 23"));
				expect(bashRow).toBeGreaterThanOrEqual(0);
				expect(screen().some(line => line.includes("out-line-0"))).toBe(false);
				const bashWordCol = screen()[bashRow]!.indexOf("seq") + 1;

				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(bashRow, bashWordCol));
				proc.terminal!.write(sgrClick(bashRow, bashWordCol));
				await waitFor(
					() => copied.at(-1) === "seq",
					() => `copied=${JSON.stringify(copied)}`,
				);
				expect(screen().some(line => line.includes("out-line-0"))).toBe(false);

				proc.terminal!.write(sgrClick(bashRow, bashWordCol));
				await waitFor(
					() => (copied.at(-1) ?? "").includes("seq 0 23"),
					() => `copied=${JSON.stringify(copied)}`,
				);
				expect(screen().some(line => line.includes("out-line-0"))).toBe(false);

				// Clear triple-click selection first, then clean click on `│` prefix expands.
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(bashRow, 2));
				await Bun.sleep(100);
				expect(screen().some(line => line.includes("out-line-0"))).toBe(false);
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(bashRow, 2));
				await waitFor(
					() => screen().some(line => line.includes("out-line-0")),
					() => screen().join("\n"),
				);
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(bashRow, 2));
				await waitFor(
					() => !screen().some(line => line.includes("out-line-0")),
					() => screen().join("\n"),
				);

				// 3. Read preview header (`Read src/a.ts`): multi-click on path selects without expanding; clicking `✓` glyph expands.
				const readRow = screen().findIndex(line => line.includes("Read src/a.ts"));
				expect(readRow).toBeGreaterThanOrEqual(0);
				expect(screen().some(line => line.includes("a11"))).toBe(false);
				const readPathCol = screen()[readRow]!.indexOf("src/a.ts") + 4;

				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(readRow, readPathCol));
				proc.terminal!.write(sgrClick(readRow, readPathCol));
				await waitFor(
					() => copied.at(-1) === "src/a.ts",
					() => `copied=${JSON.stringify(copied)}`,
				);
				expect(screen().some(line => line.includes("a11"))).toBe(false);

				proc.terminal!.write(sgrClick(readRow, readPathCol));
				await waitFor(
					() => (copied.at(-1) ?? "").includes("Read src/a.ts"),
					() => `copied=${JSON.stringify(copied)}`,
				);
				expect(screen().some(line => line.includes("a11"))).toBe(false);

				// Clear triple-click selection first, then clean click on `✓` glyph expands.
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(readRow, 5));
				await Bun.sleep(100);
				expect(screen().some(line => line.includes("a11"))).toBe(false);
				await Bun.sleep(600);
				proc.terminal!.write(sgrClick(readRow, 5));
				await waitFor(
					() => screen().some(line => line.includes("a11")),
					() => screen().join("\n"),
				);

				proc.terminal!.write("q");
				const [exitCode, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
				expect(stderrText).toBe("");
				expect(exitCode).toBe(0);
			} finally {
				proc.kill();
				proc.terminal?.close();
				engine.dispose();
			}
		},
		20_000,
	);
});

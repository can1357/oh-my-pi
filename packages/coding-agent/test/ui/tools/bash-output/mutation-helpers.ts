import { expect } from "bun:test";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import { bashArgvOutputFormat } from "../../../../src/ui/tools/bash-output/classify";
import { styledBashOutput } from "../../../../src/ui/tools/bash-output/style";

export function raw(row: TspText): string {
	return typeof row === "string" ? row : row.map(span => span.t).join("");
}

// Compare styles at their text offsets; splitting an unstyled span is not a regression.
function paint(row: TspText) {
	if (typeof row === "string") return [];
	let end = 0;
	return row.flatMap(({ t, s }) => {
		const start = end;
		end += t.length;
		return s && t.length ? [[start, end, s]] : [];
	});
}

/** Derive input bytes from independently labeled fields, then check terminal rows and native spans. */
export function checkRows(argv: readonly string[], expected: TspText[], hidden = 0, first = 0, end = expected.length) {
	const format = bashArgvOutputFormat(argv);
	if (!format) throw new Error(`Unclassified: ${JSON.stringify(argv)}`);
	const lines = expected.map(raw);
	const text = lines.join("\n");
	const { rows, spans } = styledBashOutput(
		text,
		{ kind: "traced", ranges: [{ first, end, format }] },
		lines.length - hidden,
	);
	const label = JSON.stringify({ argv, hidden, first, end, text });
	expect(rows.map(raw), label).toEqual(lines);
	expect(rows.map(paint), label).toEqual(expected.map((row, i) => (i < hidden ? [] : paint(row))));
	const native: TspSpan[] = hidden ? [{ t: `… ${hidden} earlier ${hidden === 1 ? "line" : "lines"}`, s: "dim" }] : [];
	for (let i = hidden; i < expected.length; i++) {
		if (i) native.push({ t: "\n" });
		const row = expected[i]!;
		native.push(...(typeof row === "string" ? [{ t: row }] : row));
	}
	expect(raw(spans), label).toBe(raw(native));
	expect(paint(spans), label).toEqual(paint(native));
}

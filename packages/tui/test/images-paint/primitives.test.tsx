/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRoot, isUiNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { firstCellDiff } from "@oh-my-pi/pi-tui/testing/cells";
import {
	CORPUS_DIR,
	type CorpusCase,
	corpusEnvironment,
	describeTree,
	firstDiff,
} from "@oh-my-pi/pi-tui/testing/corpus";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");

function cases(screen: string): CorpusCase[] {
	const dir = path.join(CORPUS_DIR, "primitives", screen);
	if (!fs.existsSync(dir)) return [];
	return fs
		.readdirSync(dir)
		.filter(file => file.endsWith(".dark.json"))
		.sort()
		.map(file => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as CorpusCase);
}

const IMAGE_DEVIATIONS: Record<string, string> = {
	"fallback text@20": "label cut to the 20-cell width (today's row overflows it)",
	"fallback no filename@20": "label cut to the 20-cell width (today's row overflows it)",
};

const imageCases = cases("image");
describe.skipIf(imageCases.length === 0)("primitives/image", () => {
	for (const corpusCase of imageCases) {
		test(corpusCase.case, () => {
			const inputs = corpusCase.inputs as {
				base64: string;
				mimeType: string;
				options: { filename?: string; maxWidthCells?: number; maxHeightCells?: number };
			};
			const env = corpusEnvironment(corpusCase.theme);
			const blob = registerBlob(Buffer.from(inputs.base64, "base64"), inputs.mimeType);
			const name = inputs.options.filename;
			const alt = `[Image: ${name ? `${name} ` : ""}[${inputs.mimeType}] 1x1]`;
			const maxW = signal(inputs.options.maxWidthCells);
			const maxH = signal(inputs.options.maxHeightCells);
			const failures: string[] = [];
			createRoot(dispose => {
				const node = (
					<image
						blob={blob}
						w={1}
						h={1}
						alt={alt}
						max={() => {
							const w = maxW();
							const h = maxH();
							return w === undefined && h === undefined
								? undefined
								: {
										w: w === undefined ? undefined : `${w}ch`,
										h: h === undefined ? undefined : `${h}lines`,
									};
						}}
					/>
				) as UiNode;
				corpusCase.stages.forEach((stage, index) => {
					if (stage.label === "max width 8") maxW.set(8);
					else if (stage.label === "max height 2") maxH.set(2);
					else if (index > 0) throw new Error(`unknown stage ${stage.label}`);
					const native = firstDiff(stage.native === "same" ? undefined : stage.native, describeTree(node, env));
					if (stage.native !== "same" && native) failures.push(`${stage.label} native: ${native}`);
					for (const width of corpusCase.widths) {
						const diff = firstCellDiff(stage.rows[String(width)] ?? [], paintNode(env, node, width).rows);
						const why = IMAGE_DEVIATIONS[`${corpusCase.case}@${width}`];
						if (diff && !why) failures.push(`${stage.label} @${width}: ${diff}`);
						if (!diff && why) failures.push(`${stage.label} @${width}: listed deviation now matches`);
					}
				});
				dispose();
			});
			expect(failures).toEqual([]);
		});
	}
});

test("the chart painter draws a spark series the same way, toned per value", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const node = (
			<chart kind="spark" series={[{ value: 0 }, { value: 5, tone: "error" }, { value: 10 }]} token="accent" />
		) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		expect(paintNode(env, node, 20).rows).toEqual([
			theme.fg("accent", "▁") + theme.fg("error", "▅") + theme.fg("accent", "█"),
		]);
		dispose();
	});
});

test("the chart painter draws several series in text cells within the width, each with its own marker", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const series = [
			{ label: "North", values: [12, 14, 13, 17] },
			{ label: "South", values: [20, 18, null, 25] },
		];
		const labels = ["Q1 2026", "Q2 2026", "Q3 2026", "Q4 2026"];
		for (const node of [
			<chart kind="line" labels={labels} series={series} unit="$" />,
			<chart kind="bars" labels={labels} series={series} />,
		] as UiNode[]) {
			if (!isUiNode(node)) throw new Error("expected a node");
			for (const width of [24, 60]) {
				const rows = paintNode(env, node, width).rows;
				expect(rows.length).toBeGreaterThan(2);
				for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
			}
			const legend = Bun.stripANSI(paintNode(env, node, 60).rows[0]!);
			expect(legend).toContain("● North");
			expect(legend).toContain("■ South");
		}
		dispose();
	});
});

test("the chart painter fits a scatter's axes to its points instead of from zero", () => {
	createRoot(dispose => {
		const env = corpusEnvironment("dark");
		const points = [
			{ x: 200, y: 88 },
			{ x: 220, y: 90 },
			{ x: 240, y: 93 },
			{ x: 260, y: 95 },
		];
		const node = (<chart kind="scatter" points={points} />) as UiNode;
		if (!isUiNode(node)) throw new Error("expected a node");
		const marked = paintNode(env, node, 40).rows.filter(row => Bun.stripANSI(row).includes("●"));
		expect(marked.length).toBeGreaterThanOrEqual(3);
		dispose();
	});
});

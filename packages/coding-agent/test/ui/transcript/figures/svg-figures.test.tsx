/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, nativeRendering, setNativeRenderingForTest, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { propsOf } from "../../../../src/ui/styles/messages/fill";
import {
	DEFAULT_FIGURE_CELL,
	type Embed,
	EmbedFigure,
	figureWorkSettled,
	SvgRaster,
} from "../../../../src/ui/transcript/figures";
import { single } from "../messages/harness";
import { tableChartSvg } from "../../../../src/ui/transcript/figures/table-chart";

const cell = DEFAULT_FIGURE_CELL;

test("a table whose chart cannot fit stays as the original table", () => {
	const headers = ["Service", ...Array.from({ length: 24 }, (_, at) => `M${at + 1}`)];
	const markdown = `${headers.join(" | ")}\n${headers.map(() => "---").join(" | ")}\n${Array.from(
		{ length: 6 },
		(_, row) => [`service ${row}`, ...Array.from({ length: 24 }, (_, at) => String(100 + at * 10 + row))].join(" | "),
	).join("\n")}\n`;
	expect(tableChartSvg(markdown)).toBeUndefined();
});

test("a room change redraws an SVG only when one of the rooms cuts it", async () => {
	const room = signal<number | undefined>(40);
	let raster!: SvgRaster;
	const dispose = createRoot(dispose => {
		raster = new SvgRaster({ cell, maxRows: room });
		return dispose;
	});
	const drawn = () => {
		const state = raster.state();
		if (state.status !== "ready") throw new Error(`raster ${state.status}`);
		return state.raster;
	};
	try {
		// Four rows tall at its natural size.
		raster.update(`<svg width="80" height="${4 * cell.h}"><rect width="80" height="${4 * cell.h}"/></svg>`, true);
		await figureWorkSettled();
		const natural = drawn();
		expect(natural.h).toBe(4 * cell.h);

		room.set(20);
		await figureWorkSettled();
		expect(drawn()).toBe(natural);

		room.set(2);
		await figureWorkSettled();
		expect(drawn().h).toBeLessThanOrEqual(2 * cell.h);

		room.set(20);
		await figureWorkSettled();
		expect(drawn().h).toBe(natural.h);
	} finally {
		dispose();
	}
});

test("a native SVG embed sends the SVG itself; only the terminal gets a raster", async () => {
	const restore = nativeRendering();
	setNativeRenderingForTest(true);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="32"><rect width="40" height="32"/></svg>`;
	const embed = signal<Embed | undefined>(undefined);
	let col!: UiNode;
	const dispose = createRoot(dispose => {
		col = single(
			<col>
				<EmbedFigure embed={embed} showImages={true} cell={cell} />
			</col>,
		);
		return dispose;
	});
	const shown = () => {
		const [image] = col.children();
		const props = image && propsOf<{ blob: string; w: number }>(image);
		return { ...(props?.blob ? getBlob(props.blob) : undefined), w: props?.w };
	};
	try {
		embed.set({ kind: "img", src: `data:image/svg+xml,${encodeURIComponent(svg)}`, label: "box" });
		await figureWorkSettled();
		const native = shown();
		expect(native.mime).toBe("image/svg+xml");
		expect(new TextDecoder().decode(native.bytes)).toBe(svg);
		expect(native.w).toBeUndefined();

		setNativeRenderingForTest(false);
		await figureWorkSettled();
		expect(shown()).toMatchObject({ mime: "image/png", w: 40 });
	} finally {
		dispose();
		setNativeRenderingForTest(restore);
	}
});

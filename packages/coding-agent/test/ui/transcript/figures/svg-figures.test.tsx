/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { createRoot, nativeRendering, setNativeRenderingForTest, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { getBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { propsOf } from "../../../../src/ui/styles/messages/fill";
import {
	closePartialSvg,
	DEFAULT_FIGURE_CELL,
	type Embed,
	EmbedFigure,
	figurePalette,
	figureWorkSettled,
	prepareSvg,
	rasterizeFigure,
	SvgRaster,
} from "../../../../src/ui/transcript/figures";
import { single } from "../messages/harness";

const cell = DEFAULT_FIGURE_CELL;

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

test("a streaming SVG releases superseded rasters and its last raster on dispose", async () => {
	let raster!: SvgRaster;
	const dispose = createRoot(dispose => {
		raster = new SvgRaster({ cell });
		return dispose;
	});
	const drawn = () => {
		const state = raster.state();
		if (state.status !== "ready") throw new Error(`raster ${state.status}`);
		return state.raster;
	};
	let previous: string | undefined;
	try {
		for (let i = 0; i < 4; i++) {
			raster.update(
				`<svg width="80" height="${4 * cell.h}"><rect width="${80 - i}" height="${4 * cell.h}" fill="rgb(${i * 40}, 0, 0)"/></svg>`,
				false,
			);
			await figureWorkSettled();
			const current = drawn().blob;
			if (previous !== undefined) expect(getBlob(previous)).toBeUndefined();
			previous = current;
		}
		const latest = previous;
		if (latest === undefined) throw new Error("no raster was drawn");
		expect(getBlob(latest)).toBeDefined();
		dispose();
		expect(getBlob(latest)).toBeUndefined();
	} finally {
		dispose();
	}
});

test("disposing an SVG releases a draw that lands late", async () => {
	const source = '<svg width="80" height="64"><rect width="80" height="64" fill="#123456"/></svg>';
	let raster!: SvgRaster;
	const dispose = createRoot(dispose => {
		raster = new SvgRaster({ cell });
		return dispose;
	});
	try {
		raster.update(source, true);
	} finally {
		dispose();
	}
	const svg = closePartialSvg(source);
	if (svg === null) throw new Error("expected a drawable SVG");
	const expected = await rasterizeFigure(prepareSvg(svg, figurePalette(currentTheme())), cell);
	const id = expected.blob;
	releaseBlob(id);
	await figureWorkSettled();
	expect(getBlob(id)).toBeUndefined();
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

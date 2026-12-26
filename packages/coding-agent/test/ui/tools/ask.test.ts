import { expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { getBlob, releaseBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { type PaintImages, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/ask";
import { askPresenter } from "../../../src/ui/tools/ask";
import { MAX_PICTURE_ROWS, standaloneSvg } from "../../../src/ui/forms/html-form/media";
import { figureWorkSettled, rasterizeFigure } from "../../../src/ui/transcript/figures/svg";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

test("a streaming ask draws the form written so far, up to its last whole tag, until the call runs", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const html =
		"<form><p>Pick the empty state.</p><fieldset><legend>Empty state</legend>" +
		'<label><input type="radio" name="empty" value="rail" checked> Rail + composer</label>' +
		'<label><input type="radio" name="empty" value="flush"> Flush row</label></fieldset>' +
		'<label>Notes <textarea name="notes" placeh';
	const call = new ToolCall({ id: "ask-1", name: "ask", presenter: askPresenter, args: { html } });
	const rows = plainToolRows(call, env);
	const text = rows.join("\n");
	expect(text).toContain("Pick the empty state.");
	expect(text).toContain("Empty state");
	expect(text).toContain("◉ Rail + composer");
	expect(text).toContain("○ Flush row");
	expect(text).not.toContain("<");

	call.setExecutionStarted();
	expect(plainToolRows(call, env).join("").trim()).toBe("");
});

test("a streaming ask's svg fence only grows, so Tern keeps drawing it on instead of starting over", () => {
	const svg =
		'<svg viewBox="0 0 64 32" aria-label="Rail">\n  <g fill="currentColor">\n    <rect width="64" height="16"/>\n' +
		'    <text x="4" y="28">tern &amp; lib</text>\n  </g>\n  <style>.a{fill:red}</style>\n</svg>';
	const html = `<form><p>Mockup</p>${svg}<p>Pick one.</p></form>`;
	const call = new ToolCall({ id: "ask-fence", name: "ask", presenter: askPresenter, args: { html: "" } });
	createRoot(dispose => {
		try {
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a transcript tool node");
			const figure = (): { text: string; stream?: boolean } | undefined => {
				const nodes = [node];
				for (const at of nodes) nodes.push(...at.children());
				return nodes.find(at => at.kind === "md" && at.props().role === "omp.ask.figure")?.props() as
					| { text: string; stream?: boolean }
					| undefined;
			};
			let last = "";
			// The streamed html drops a tag still being written, so the paragraph follows the svg once `<p>` is whole.
			const followed = html.indexOf("<p>Pick") + "<p>".length;
			for (let end = 1; end <= html.length; end++) {
				call.updateArgs({ html: html.slice(0, end) });
				const shown = figure();
				if (!shown) continue;
				expect(shown.text.startsWith(last)).toBe(true);
				expect(shown.stream).toBe(end < followed);
				last = shown.text;
			}
			call.setArgsComplete();
			const done = figure();
			expect(done?.stream).toBe(false);
			expect(done?.text.startsWith(last)).toBe(true);
			expect(done?.text.endsWith("</style>\n</svg>\n```")).toBe(true);
		} finally {
			dispose();
			call.dispose();
		}
	});
});

test("closing a streaming ask releases a draw that lands late", async () => {
	const theme = loadThemeSync("dark");
	const images: PaintImages = {
		cell: () => ({ w: 8, h: 16 }),
		rasterCell: () => ({ w: 8, h: 16 }),
		rows: (source, request) => ({
			rows: Array.from({ length: Math.ceil(source.heightPx / 16) }, () => `IMG ${source.key}`),
			columns: request.maxColumns ?? 10,
			state: "image",
		}),
	};
	const env = staticEnvironment(theme, { images });
	const markup = '<svg width="64" height="32" aria-label="Late"><rect width="64" height="32" fill="#123456"/></svg>';
	const call = new ToolCall({
		id: "ask-late-svg",
		name: "ask",
		presenter: askPresenter,
		args: { html: `<form><p>Mockup</p>${markup}</form>` },
	});
	const { node, dispose } = createRoot(dispose => {
		const node = ToolBlock({ call });
		if (!isUiNode(node)) throw new Error("Expected a transcript tool node");
		return { node, dispose };
	});
	try {
		paintNode(env, node, 80);
	} finally {
		dispose();
	}
	try {
		const expected = await rasterizeFigure(standaloneSvg(markup, theme), { w: 8, h: 16 }, MAX_PICTURE_ROWS);
		const id = expected.blob;
		releaseBlob(id);
		await figureWorkSettled();
		expect(getBlob(id)).toBeUndefined();
	} finally {
		call.dispose();
	}
});

test("a streaming ask draws its svg on a terminal with images, redrawing it as it grows", async () => {
	// Each picture row names the blob it shows.
	const images: PaintImages = {
		cell: () => ({ w: 8, h: 16 }),
		rasterCell: () => ({ w: 8, h: 16 }),
		rows: (source, request) => ({
			rows: Array.from({ length: Math.ceil(source.heightPx / 16) }, () => `IMG ${source.key}`),
			columns: request.maxColumns ?? 10,
			state: "image",
		}),
	};
	const env = staticEnvironment(loadThemeSync("dark"), { images });
	const svg = '<form><p>Mockup</p><svg width="64" height="32" aria-label="Rail"><rect width="64" height="16"/>';
	const call = new ToolCall({ id: "ask-svg", name: "ask", presenter: askPresenter, args: { html: svg } });
	await createRoot(async dispose => {
		try {
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a transcript tool node");
			// The blobs the painted rows show; painting asks for the draws.
			const blobs = (): string[] => [
				...new Set(
					paintNode(env, node, 80).rows.flatMap(row => /IMG (\w+)/.exec(Bun.stripANSI(row))?.slice(1) ?? []),
				),
			];
			expect(blobs()).toEqual([]);
			await figureWorkSettled();
			const first = blobs();
			expect(first).toHaveLength(1);

			call.updateArgs({ html: `${svg}<circle cx="8" cy="24" r="6"/>` });
			expect(blobs()).toEqual(first);
			await figureWorkSettled();
			const grown = blobs();
			expect(grown).toHaveLength(1);
			expect(grown).not.toEqual(first);
			expect(getBlob(first[0] ?? "")).toBeUndefined();
			const latest = grown[0]!;
			dispose();
			expect(getBlob(latest)).toBeUndefined();
		} finally {
			dispose();
			call.dispose();
		}
	});
});

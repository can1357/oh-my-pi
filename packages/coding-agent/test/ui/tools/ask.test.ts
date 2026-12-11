import { expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { getBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { type PaintImages, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/ask";
import { askPresenter } from "../../../src/ui/tools/ask";
import { figureWorkSettled } from "../../../src/ui/transcript/figures/svg";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows, toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/ask", name: "ask", presenter: askPresenter });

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
		} finally {
			dispose();
		}
	});
});

test("renders asyncJobId as neutral status and cancelled as muted status", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const asyncCall = new ToolCall({
		id: "ask-async",
		name: "ask",
		presenter: askPresenter,
		args: { html: "<form><input name='a'></form>", async: true, title: "DB Choice" },
	});
	asyncCall.updateResult(
		{
			content: [{ type: "text", text: "Async ask dispatched" }],
			details: { answers: [], asyncJobId: "ask-db-1" },
		},
		false,
	);
	const asyncText = plainToolRows(asyncCall, env).join("\n");
	expect(asyncText).toContain("Dispatched async ask (ask-db-1)");

	const cancelledCall = new ToolCall({
		id: "ask-cancelled",
		name: "ask",
		presenter: askPresenter,
		args: { html: "<form><input name='a'></form>" },
	});
	cancelledCall.updateResult(
		{
			content: [{ type: "text", text: "Cancelled" }],
			details: { answers: [], cancelled: true },
		},
		false,
	);
	const cancelledText = plainToolRows(cancelledCall, env).join("\n");
	expect(cancelledText).toContain("Cancelled by user");
});

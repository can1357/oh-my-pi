import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../src/config/settings";
import type { ExtensionFormDialogResult } from "../src/extensibility/extensions";
import type { ToolSession } from "../src/tools";
import { AskTool } from "../src/tools/ask";
import { TERN_MAX_FORM_IMAGE_BYTES } from "../src/ui/forms/html-form/image-limits";

/** A PNG whose header says `width`x`height`, padded to `bytes`: all the guard reads of a file. */
function pngOfSize(width: number, height: number, bytes = 64): Uint8Array {
	const png = new Uint8Array(bytes);
	png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
	new DataView(png.buffer).setUint32(16, width);
	new DataView(png.buffer).setUint32(20, height);
	return png;
}

const form = (...sources: string[]) =>
	`<form>${sources.map(src => `<img src="${src}" alt="shot">`).join("")}<label><input type="radio" name="ok" value="y" checked> OK</label></form>`;

describe("AskTool pictures under Tern", () => {
	let dir: string;
	let formDialog: ReturnType<typeof vi.fn<(html: string) => Promise<ExtensionFormDialogResult | undefined>>>;
	let programBefore: string | undefined;

	const ask = (html: string) =>
		new AskTool({
			cwd: dir,
			hasUI: true,
			settings: Settings.isolated({ "ask.notify": "off", "speech.enabled": false }),
			getPlanModeState: () => ({ enabled: false }),
		} as unknown as ToolSession).execute("ask-img", { html }, undefined, undefined, {
			hasUI: true,
			ui: { formDialog },
			abort: vi.fn(),
		} as unknown as AgentToolContext);

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "ask-tern-img-"));
		formDialog = vi.fn(async () => ({ data: { ok: "y" } }));
		programBefore = Bun.env.TERM_PROGRAM;
		Bun.env.TERM_PROGRAM = "tern";
	});

	afterEach(async () => {
		if (programBefore === undefined) delete Bun.env.TERM_PROGRAM;
		else Bun.env.TERM_PROGRAM = programBefore;
		await fs.rm(dir, { recursive: true, force: true });
	});

	it("refuses an image over 4096 px on a side, naming the file and size, without opening the form", async () => {
		await Bun.write(path.join(dir, "board.png"), pngOfSize(5000, 3000));
		const result = await ask(form("board.png"));
		expect(result.isError).toBe(true);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("board.png");
		expect(text).toContain("5000x3000");
		expect(text).toContain("4096");
		expect(text).toContain("native resolution");
		expect(formDialog).not.toHaveBeenCalled();
	});

	it("opens a form whose images are exactly at the side limit", async () => {
		await Bun.write(path.join(dir, "wide.png"), pngOfSize(4096, 4096));
		const result = await ask(form("wide.png"));
		expect(result.isError).toBeUndefined();
		expect(formDialog).toHaveBeenCalledTimes(1);
	});

	it("refuses images that are each small but weigh over the form limit together", async () => {
		const half = Math.floor(TERN_MAX_FORM_IMAGE_BYTES / 2) + 1;
		await Bun.write(path.join(dir, "a.png"), pngOfSize(800, 600, half));
		await Bun.write(path.join(dir, "b.png"), pngOfSize(800, 600, half));
		const result = await ask(form("a.png", "b.png"));
		expect(result.isError).toBe(true);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("a.png");
		expect(text).toContain("b.png");
		expect(text).toContain("6.0 MB");
		expect(formDialog).not.toHaveBeenCalled();
	});

	it("lets a form with a missing image through: the form shows that failure itself", async () => {
		const result = await ask(form("nowhere.png"));
		expect(result.isError).toBeUndefined();
		expect(formDialog).toHaveBeenCalledTimes(1);
	});

	it("leaves oversized images alone outside Tern", async () => {
		Bun.env.TERM_PROGRAM = "kitty";
		await Bun.write(path.join(dir, "board.png"), pngOfSize(5000, 3000));
		const result = await ask(form("board.png"));
		expect(result.isError).toBeUndefined();
		expect(formDialog).toHaveBeenCalledTimes(1);
	});
});

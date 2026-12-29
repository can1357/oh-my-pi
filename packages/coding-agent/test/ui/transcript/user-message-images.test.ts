import { afterEach, expect, test } from "bun:test";
import { createRoot, isUiNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { type Block, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/messages/user";
import { UserMessage, type UserMessageModel } from "../../../src/ui/transcript/messages/user-message";

const RED_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
const INLINE = "File=inline=1;";
const caps: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: false,
	images: "iterm",
	kittyKeyboard: true,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: { w: 10, h: 20 },
	cellAspect: null,
	multiplexer: null,
	textSizing: false,
	tsp: false,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
	glyphs: false,
};

let dispose: (() => void) | undefined;
afterEach(() => {
	dispose?.();
	dispose = undefined;
});

async function picture() {
	const data = await new Bun.Image(Buffer.from(RED_PNG, "base64")).resize(200, 100).png().toBase64();
	return { type: "image" as const, data, mimeType: "image/png" };
}

/** The bubble for `model`, painted by a terminal that draws images (`images: false`: one that draws none). */
function paint(model: UserMessageModel, options: { images?: boolean } = {}): () => Block {
	let node: UiNode | undefined;
	createRoot(d => {
		dispose = d;
		const built = UserMessage({ model });
		if (!isUiNode(built)) throw new Error("expected a ui node");
		node = built;
	});
	const capabilities = () => caps;
	const images = new TerminalImages({ capabilities, placeholders: () => false });
	const env = staticEnvironment(currentTheme(), {
		images: options.images === false ? undefined : driverImages(images, capabilities),
	});
	return () => paintNode(env, node!, 80);
}

test("a sent prompt's attached images draw under the bubble, after its prompt mark's row", async () => {
	const image = await picture();
	const { rows, historyMark } = paint({ richText: ["see shot"], images: [image, image], promptZones: true })();
	const drawn = rows.findIndex(row => row.includes(INLINE));
	expect(historyMark).toBeDefined();
	expect(rows[historyMark!.row]).toContain("see shot");
	expect(drawn).toBeGreaterThan(historyMark!.row);
	expect(rows.filter(row => row.includes(INLINE))).toHaveLength(2);
});

test("the images follow terminal.showImages and leave a terminal without images unchanged", async () => {
	const image = await picture();
	const show = signal(true);
	const block = paint({ richText: ["see shot"], images: [image], showImages: show });
	expect(block().rows.join("\n")).toContain(INLINE);

	show.set(false);
	const hidden = block().rows;
	dispose?.();
	expect(hidden).toEqual(paint({ richText: ["see shot"] })().rows);

	const plain = paint({ richText: ["see shot"], images: [image] }, { images: false })().rows;
	dispose?.();
	expect(plain).toEqual(paint({ richText: ["see shot"] }, { images: false })().rows);
});

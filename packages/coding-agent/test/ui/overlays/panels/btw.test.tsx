/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	createRoot,
	nativeRendering,
	resolveChildren,
	setNativeRenderingForTest,
	type Signal,
	signal,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { BtwNoteHost } from "../../../../src/modes/view-model/overlays/btw-note";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import { patchLatestBtwTurn } from "../../../../src/session/btw-turn";
import "../../../../src/ui/styles/messages/index";
import { propsOf } from "../../../../src/ui/styles/messages/fill";
import { BtwCard } from "../../../../src/ui/transcript/btw-aside";
import { DEFAULT_FIGURE_CELL, figureWorkSettled } from "../../../../src/ui/transcript/figures";
import { encodeRawPng } from "../../../../src/utils/png-encode";
import { KITTY } from "../../transcript/messages/harness";
import { nodeAtKeypath } from "../harness";

const NOTE_BASE: BtwHistoryRecord = {
	id: "r1",
	leafId: null,
	question: "Why is `bun test` slow?",
	answer: "Because of **reasons**.\n<inject>Stop running the full suite.</inject>\nDone.",
	status: "complete",
	createdAt: 1,
	updatedAt: 1,
};
const NOTE_RUNNING: BtwHistoryRecord = { ...NOTE_BASE, answer: "", status: "running" };

const descendants = (node: UiNode): UiNode[] => [node, ...node.children().flatMap(descendants)];

/** A card whose answer shows `shot.png` from a temp directory, once the picture loaded. */
async function withPictureCard(
	name: "aside" | "btw",
	native: boolean,
	body: (card: () => UiNode, record: Signal<BtwHistoryRecord>, renderEmbeds: Signal<boolean>) => void,
): Promise<void> {
	const restore = nativeRendering();
	setNativeRenderingForTest(native);
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-figure-"));
	await Bun.write(path.join(cwd, "shot.png"), encodeRawPng(new Uint8Array(12), 4, 1, 3));
	const record = signal<BtwHistoryRecord>({
		...NOTE_BASE,
		answer: 'Before\n\n<img src="shot.png" alt="shot">\n\nAfter',
	});
	const renderEmbeds = signal(true);
	const host: BtwNoteHost = { menu: () => [], injectState: () => undefined, canSteer: () => false, run: () => {} };
	const { nodes, dispose } = createRoot(dispose => ({
		dispose,
		nodes: resolveChildren(() => (
			<BtwCard
				name={name}
				record={record}
				folded={() => false}
				foldKey={() => ""}
				native={() => native}
				host={host}
				figures={{
					display: {
						showImages: () => true,
						renderSvg: () => true,
						renderEmbeds,
						figureCell: () => DEFAULT_FIGURE_CELL,
						figureRows: () => undefined,
					},
					host: { cwd: () => cwd },
				}}
			/>
		)),
	}));
	try {
		descendants(nodes()[0]!);
		await figureWorkSettled();
		body(() => nodes()[0]!, record, renderEmbeds);
		await figureWorkSettled();
	} finally {
		dispose();
		setNativeRenderingForTest(restore);
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

for (const name of ["aside", "btw"] as const) {
	test(`Tern shows an ${name} answer's image in place and keeps it while a follow-up streams`, () =>
		withPictureCard(name, true, (card, record) => {
			const shown = () =>
				descendants(card()).flatMap(node => {
					const { text, blob } = propsOf<{ text: string; blob: string }>(node);
					return node.kind === "image" ? [blob] : node.kind === "md" ? [text] : [];
				});
			const [before, blob, after] = shown();
			expect([before, after]).toEqual(["Before", "After"]);
			expect(blob).toBeString();
			record.set({ ...record(), followUps: [NOTE_RUNNING] });
			for (const answer of ["More", 'More\n\n<img src="sh', "More detail"]) {
				record.set(patchLatestBtwTurn(record(), { answer }));
				// A picture loading again would have no blob yet.
				expect(shown().slice(0, 3)).toEqual(["Before", blob, "After"]);
				expect(shown().join("\n")).not.toContain("<img");
			}
		}));

	test(`a terminal draws an ${name} answer's image on whole rows below the rail`, () =>
		withPictureCard(name, false, card => {
			const capabilities = () => KITTY;
			const images = driverImages(new TerminalImages({ capabilities }), capabilities);
			const { rows } = paintNode(staticEnvironment(currentTheme(), { images }), card(), 80);
			const text = rows.join("\n");
			expect(text).not.toContain("<img");
			expect(text).toContain("▣ shot");
			const rail = currentTheme().symbols.symbol("btw.rail");
			const drawn = rows.filter(row => row.includes("\x1b_Ga=p"));
			expect(drawn).toHaveLength(1);
			expect(drawn[0]).not.toContain(rail);
		}));
}

test("Tern groups an answer's consecutive images and keeps a loaded one as the text around it changes", () =>
	withPictureCard("btw", true, (card, record) => {
		const images = (node: UiNode) => descendants(node).filter(child => child.kind === "image");
		const [loaded] = images(card()).map(node => propsOf<{ blob: string }>(node).blob);
		const tags = ["shot", "two", "three"].map(alt => `<img src="shot.png" alt="${alt}">`);
		record.set(patchLatestBtwTurn(record(), { answer: `New first line\n\n${tags.join("\n\n")}\n\nAfter` }));
		const group = descendants(card()).filter(node => propsOf<{ role: string }>(node).role === "omp.embeds");
		expect(group).toHaveLength(1);
		const props = images(group[0]!).map(node => propsOf<{ alt: string; blob: string }>(node));
		expect(props.map(({ alt }) => alt)).toEqual(["shot", "two", "three"]);
		expect(loaded).toBeString();
		expect(props[0]!.blob).toBe(loaded);
	}));

test("a video in a /btw reply has its own player outside the picture group", () =>
	withPictureCard("btw", true, (card, record) => {
		const answer = '<img src="shot.png">\n<video src="clip.mp4"></video>';
		record.set(patchLatestBtwTurn(record(), { answer }));
		const nodes = descendants(card());
		const group = nodes.find(node => propsOf<{ role: string }>(node).role === "omp.embeds")!;
		expect(descendants(group).some(node => node.kind === "media")).toBe(false);
		const player = nodes.find(node => node.kind === "media")!;
		expect(propsOf<{ path: string }>(player).path).toEndWith(`${path.sep}clip.mp4`);
	}));

test("turning embeds off updates a settled card", () =>
	withPictureCard("btw", true, (card, _record, renderEmbeds) => {
		renderEmbeds.set(false);
		const nodes = descendants(card());
		expect(nodes.some(node => node.kind === "image")).toBe(false);
		expect(nodes.some(node => propsOf<{ text: string }>(node).text?.includes("<img"))).toBe(true);
	}));

test("streaming a follow-up keeps both turns' pictures", () => {
	const picture = (width: number): ImageContent => ({
		type: "image",
		mimeType: "image/png",
		data: encodeRawPng(new Uint8Array(width * 3), width, 1, 3).toString("base64"),
	});
	const record = signal<BtwHistoryRecord>({
		...NOTE_BASE,
		images: [picture(2)],
		followUps: [{ ...NOTE_RUNNING, images: [picture(3)] }],
	});
	const host: BtwNoteHost = { menu: () => [], injectState: () => undefined, canSteer: () => false, run: () => {} };
	createRoot(dispose => {
		try {
			const nodes = resolveChildren(() => (
				<BtwCard name="btw" record={record} folded={() => false} foldKey={() => ""} host={host} />
			));
			const at = (path: string) => nodeAtKeypath(nodes()[0]!, path)?.props();
			expect(at("turn-0/0/#1")).toMatchObject({ w: 2, h: 1 });
			expect(at("turn-1/1/#1")).toMatchObject({ w: 3, h: 1 });
			record.set(patchLatestBtwTurn(record(), { answer: "More detail" }));
			expect(at("turn-1/2")).toMatchObject({ text: "More detail", stream: true });
			expect(at("turn-0/0/#1")).toMatchObject({ w: 2, h: 1 });
			expect(at("turn-1/1/#1")).toMatchObject({ w: 3, h: 1 });
		} finally {
			dispose();
		}
	});
});

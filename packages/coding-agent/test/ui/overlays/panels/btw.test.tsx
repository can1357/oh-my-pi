/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { createRoot, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import type { BtwNoteHost } from "../../../../src/modes/view-model/overlays/btw-note";
import type { BtwHistoryRecord } from "../../../../src/session/btw-history-model";
import { patchLatestBtwTurn } from "../../../../src/session/btw-turn";
import { BtwCard } from "../../../../src/ui/transcript/btw-aside";
import { encodeRawPng } from "../../../../src/utils/png-encode";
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

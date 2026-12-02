/** @jsxImportSource @oh-my-pi/pi-tui */
/** The sub-agent transcript viewer's message input takes dictation: found as the focused field, mic drawn at the caret. */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createRoot, createSurface } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { AgentTranscriptViewer } from "../../../../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../../../../src/ui/overlays/panels/agent-transcript-viewer-model";

it("types a dictated phrase into the message input and shows the mic there", async () => {
	await createRoot(async dispose => {
		const model = new AgentTranscriptViewerModel({
			agentId: "Main/worker",
			transcript: { fs, parseEntries: () => [] },
			registry: { get: () => ({ kind: "task", status: "running", parentId: "Main" }) },
			observers: { getSession: () => undefined },
			lifecycle: () => ({ ensureLive: async () => ({ prompt: async () => undefined }) }),
			terminalRows: () => 24,
			expandKeys: ["ctrl+o"],
			hubKeys: ["ctrl+s"],
			onClose: () => {},
			onHubClose: () => {},
			pollMs: 3_600_000,
		});
		const surface = createSurface(() => ({
			layer: (
				<col>
					<AgentTranscriptViewer model={model} />
				</col>
			),
		}));
		await nextTurn();
		const [overlay] = surface.layer();
		surface.focus(overlay!);
		const field = surface.editableField();
		expect(field?.node.kind).toBe("editor");
		expect(field!.replace(0, 0, "check the tests")).toBe(true);
		expect(model.draft.text).toBe("check the tests");
		const rows = () => paintNode(corpusEnvironment("dark"), surface.layer()[0]!, 100, 24).rows.join("\n");
		expect(rows()).toContain("check the tests");
		field!.setCaretGlyph("◉");
		expect(rows()).toContain("check the tests◉");
		field!.setCaretGlyph(undefined);
		expect(rows()).not.toContain("◉");
		model.dispose();
		dispose();
	});
});

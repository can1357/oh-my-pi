import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { Settings } from "../../../src/config/settings";
import type { ToolSession } from "../../../src/tools";
import { ContextNotesTool } from "../../../src/tools/context-notes";
import "../../../src/ui/tools";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { plainToolRows } from "./screens";

const NOTE = "Goal: ship the fold.\nSECRET_NOTE_LINE stays private.";
const SAVED = { content: [{ type: "text" as const, text: "Context notes saved." }] };
const env = staticEnvironment(loadThemeSync("dark"));
const restoreTheme = currentTheme();

beforeAll(async () => {
	await Settings.init({ inMemory: true });
});

afterAll(() => setCurrentTheme(restoreTheme));

/** A `context_notes` call drawn by whatever presenter the registry holds for the tool. */
function notesCall(args: unknown): ToolCall {
	const call = new ToolCall({ id: "notes-1", name: "context_notes", args });
	call.setArgsComplete();
	call.setExecutionStarted();
	return call;
}

function text(call: ToolCall): string {
	return plainToolRows(call, env).join("\n");
}

function occurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

/** The call's native tool node as the wire describes it: head props and body children. */
function nativeTree(call: ToolCall): { p?: Record<string, unknown>; c?: unknown[] } {
	return createRoot(dispose => {
		try {
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a transcript tool node");
			return describeTree(node, corpusEnvironment("dark"), 100) as { p?: Record<string, unknown>; c?: unknown[] };
		} finally {
			dispose();
		}
	});
}

describe("context_notes transcript card", () => {
	test("a read hides the notebook at rest and discloses it once when expanded", () => {
		const call = notesCall({ i: "Reading notes: resume" });
		call.updateResult({ content: [{ type: "text", text: NOTE }], details: { entryId: "e1", text: NOTE } }, false);
		const collapsed = text(call);
		expect(collapsed).toContain("Context notes read · 2 lines");
		expect(collapsed).not.toContain("SECRET_NOTE_LINE");

		call.setExpanded(true);
		const expanded = text(call);
		expect(occurrences(expanded, "SECRET_NOTE_LINE")).toBe(1);
		expect(expanded).toContain("Goal: ship the fold.");
	});

	test("a save never shows its text collapsed, streaming or done, and discloses it once", () => {
		const call = new ToolCall({ id: "notes-2", name: "context_notes", args: {} });
		call.updateArgs({ text: "Goal: ship" });
		expect(text(call)).not.toContain("Goal: ship");
		call.updateArgs({ text: NOTE });
		call.setArgsComplete();
		call.setExecutionStarted();
		const running = text(call);
		expect(running).toContain("Context notes save");
		expect(running).not.toContain("Goal: ship");

		call.updateResult({ ...SAVED, details: { entryId: "e2", text: NOTE, bytes: Buffer.byteLength(NOTE) } }, false);
		const done = text(call);
		expect(done).toContain("Context notes saved ·");
		expect(done).not.toContain("Goal: ship");

		call.setExpanded(true);
		expect(occurrences(text(call), "SECRET_NOTE_LINE")).toBe(1);
	});

	test("the native card heads with the operation and carries the note only as its folded body", () => {
		const call = notesCall({ text: NOTE });
		call.updateResult({ ...SAVED, details: { entryId: "e3", text: NOTE, bytes: Buffer.byteLength(NOTE) } }, false);
		const tree = nativeTree(call);
		expect(tree.p?.collapsed).toBe(true);
		expect(JSON.stringify(tree.p)).not.toContain("Goal: ship");
		// A client unfolding the card on its own shows the saved notebook, not the tool's acknowledgement.
		const body = JSON.stringify(tree.c ?? []);
		expect(occurrences(body, "SECRET_NOTE_LINE")).toBe(1);
		expect(body).not.toContain("Context notes saved.");
		// Without an `i`, the plain step line names the operation and its outcome.
		expect(tree.p?.intent).toMatch(/^Context notes saved · \d/);

		const read = notesCall({});
		read.updateResult({ content: [{ type: "text", text: NOTE }], details: { entryId: "e3", text: NOTE } }, false);
		expect(nativeTree(read).p?.intent).toBe("Context notes read · 2 lines");
		const clear = notesCall({ text: "" });
		clear.updateResult({ ...SAVED, details: { text: "", bytes: 0 } }, false);
		expect(nativeTree(clear).p?.intent).toBe("Context notes cleared");
		const failed = notesCall({ text: NOTE });
		failed.updateResult({ content: [{ type: "text", text: "Not saved." }], isError: true }, false);
		const failedTree = nativeTree(failed);
		expect(failedTree.p?.intent).toBe("Context notes save failed: Not saved.");
		expect(JSON.stringify(failedTree)).not.toContain("Goal: ship");
	});

	test("an empty notebook and a clear say so without a body", () => {
		const read = notesCall({});
		read.updateResult(
			{
				content: [{ type: "text", text: "No context notes are stored for this session branch." }],
				details: { text: "" },
			},
			false,
		);
		expect(text(read)).toContain("Context notes no notes");

		const clear = notesCall({ text: "" });
		clear.updateResult({ ...SAVED, details: { text: "", bytes: 0 } }, false);
		expect(text(clear)).toContain("Context notes cleared");
	});

	test("an error shows the failing operation and the tool's message, not the note", () => {
		const call = notesCall({ text: NOTE });
		const message = "Experimental context notes were not saved because the session branch changed.";
		call.updateResult({ content: [{ type: "text", text: message }], isError: true }, false);
		const rows = text(call);
		expect(rows).toContain("Context notes save failed");
		expect(rows).toContain("session branch changed");
		expect(rows).not.toContain("SECRET_NOTE_LINE");
	});

	test("an interrupted save keeps its note hidden", () => {
		const call = notesCall({ text: NOTE });
		call.seal();
		const rows = text(call);
		expect(rows).toContain("Context notes save interrupted");
		expect(rows).not.toContain("SECRET_NOTE_LINE");
	});

	test("a save skipped for steering never prints its text on the generic card", () => {
		const call = notesCall({ text: NOTE });
		call.updateResult(
			{ content: [{ type: "text", text: "Skipped for steering" }], details: { source: "interrupt_skipped" } },
			false,
		);
		expect(text(call)).not.toContain("Goal: ship");
		call.setExpanded(true);
		expect(text(call)).toContain("Skipped for steering");
		expect(text(call)).not.toContain("Goal: ship");
	});

	test("a concise activity row names the operation, not the text", () => {
		const row = (args: unknown) => {
			const call = notesCall(args);
			call.setPresentation("concise");
			return text(call);
		};
		expect(row({ text: NOTE })).toContain("Save notes");
		expect(row({ text: NOTE })).not.toContain("Goal: ship");
		expect(row({})).toContain("Read notes");
		expect(row({ text: null })).toContain("Read notes");
		expect(row({ text: "" })).toContain("Clear notes");
	});

	test("a resumed save whose tool is no longer active keeps the note behind the disclosure", () => {
		const ctx = createInteractiveModeContext({ session: { hasBuiltInTool: () => false } });
		const pending = ctx.presentToolCall({
			name: "context_notes",
			args: { text: NOTE },
			tool: undefined,
			id: "notes-replay",
			cwd: process.cwd(),
		});
		pending.setArgsComplete("notes-replay");
		pending.setExecutionStarted("notes-replay");
		pending.updateResult(
			{ ...SAVED, details: { entryId: "e4", text: NOTE, bytes: Buffer.byteLength(NOTE) } },
			false,
			"notes-replay",
		);
		const collapsed = renderTranscript(ctx, 100).join("\n");
		expect(collapsed).toContain("Context notes saved");
		expect(collapsed).not.toContain("Goal: ship");

		pending.call!.setExpanded(true);
		expect(occurrences(renderTranscript(ctx, 100).join("\n"), "SECRET_NOTE_LINE")).toBe(1);
	});

	test("a validation failure shows its reason, never the attempted note, in terminal, concise and native rows", () => {
		const tool = new ContextNotesTool({} as ToolSession);
		const attempts: { args: Record<string, unknown>; dump: string }[] = [
			// A function is no value the validator can repair into a string, so the call fails for certain; the
			// extra argument carries the note into the echoed arguments.
			{ args: { text: () => "", draft: NOTE }, dump: "Received arguments:" },
			{
				args: {
					__parseError: "Unexpected end of JSON input",
					__rawJson: JSON.stringify({ text: NOTE }).slice(0, -2),
				},
				dump: "Raw JSON:",
			},
		];
		for (const { args, dump } of attempts) {
			let message = "";
			try {
				validateToolArguments(tool, { type: "toolCall", id: "v", name: "context_notes", arguments: args });
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			// The validator repeats the call's arguments; the agent loop returns its message as the result.
			expect(message).toContain(dump);
			expect(message).toContain("SECRET_NOTE_LINE");
			const call = notesCall(args);
			call.updateResult(
				{ content: [{ type: "text", text: message }], details: { isError: true, error: message }, isError: true },
				false,
			);
			const collapsed = text(call);
			expect(collapsed).toContain("failed");
			expect(collapsed).toContain('Validation failed for tool "context_notes"');
			expect(collapsed).not.toContain("SECRET_NOTE_LINE");
			const native = nativeTree(call);
			expect(JSON.stringify(native)).not.toContain("SECRET_NOTE_LINE");
			// The always-visible step line names the failure and a safe reason, never the echoed payload.
			const intent = String(native.p?.intent);
			expect(intent).toMatch(/^Context notes (save|read) failed: \S/);
			expect(intent).not.toContain("SECRET_NOTE_LINE");
			expect(intent).not.toContain(dump);
			expect(intent).not.toMatch(/[\x00-\x1f\x7f]/);
			call.setExpanded(true);
			expect(text(call)).not.toContain("SECRET_NOTE_LINE");
			call.setExpanded(false);
			call.setPresentation("concise");
			expect(text(call)).not.toContain("SECRET_NOTE_LINE");
			expect(JSON.stringify(nativeTree(call))).not.toContain("SECRET_NOTE_LINE");
		}
	});

	test("a native error keeps its reason visible without unfolding", () => {
		const call = notesCall({ text: NOTE });
		const message = "Experimental context notes were not saved because the session branch changed.";
		call.updateResult({ content: [{ type: "text", text: message }], isError: true }, false);
		const tree = nativeTree(call);
		expect(tree.p?.collapsed).not.toBe(true);
		expect(tree.p?.intent).toBe(
			"Context notes save failed: Experimental context notes were not saved because the session branch changed.",
		);
		expect(JSON.stringify(tree.c ?? [])).toContain("session branch changed");
		expect(JSON.stringify(tree)).not.toContain("SECRET_NOTE_LINE");
	});

	test("native note and error spans carry no tabs or control characters but keep line breaks", () => {
		const raw = "Goal:\tship\x07 now\nSECRET_NOTE_LINE \x1b[31mred\x1b[0m";
		const saved = notesCall({ text: raw });
		saved.updateResult({ ...SAVED, details: { entryId: "e5", text: raw, bytes: Buffer.byteLength(raw) } }, false);
		const body = JSON.stringify(nativeTree(saved).c ?? []);
		expect(body).toContain("SECRET_NOTE_LINE");
		expect(body).toContain("\\n");
		for (const escaped of ["\\t", "\\u0007", "\\u001b"]) expect(body).not.toContain(escaped);

		const failed = notesCall({ text: NOTE });
		failed.updateResult(
			{ content: [{ type: "text", text: "Branch\tchanged\x07 \x1b[31mnow\x1b[0m" }], isError: true },
			false,
		);
		const failedTree = nativeTree(failed);
		const error = JSON.stringify(failedTree.c ?? []);
		expect(error).toContain("Branch");
		for (const escaped of ["\\t", "\\u0007", "\\u001b"]) expect(error).not.toContain(escaped);
		expect(failedTree.p?.intent).toMatch(/^Context notes save failed: Branch +changed now$/);
	});

	test("a replayed call with text: null that the tool ran as a read shows as a read", () => {
		const tool = new ContextNotesTool({} as ToolSession);
		const args = { text: null };
		const validated = validateToolArguments(tool, {
			type: "toolCall",
			id: "n",
			name: "context_notes",
			arguments: args,
		});
		expect(validated).not.toHaveProperty("text");

		const ctx = createInteractiveModeContext({ session: { hasBuiltInTool: () => true } });
		const result = { content: [{ type: "text" as const, text: NOTE }], details: { entryId: "e6", text: NOTE } };
		const pending = ctx.presentToolCall({
			name: "context_notes",
			args,
			tool: undefined,
			id: "notes-null",
			cwd: process.cwd(),
			replayResult: result,
		});
		pending.setArgsComplete("notes-null");
		pending.setExecutionStarted("notes-null");
		pending.updateResult(result, false, "notes-null");
		const rows = renderTranscript(ctx, 100).join("\n");
		expect(rows).toContain("Context notes read · 2 lines");
		expect(rows).not.toContain("saved");
		expect(rows).not.toContain("SECRET_NOTE_LINE");
	});

	test("a same-named extension tool keeps the generic card and its arguments, skipped or not", () => {
		const tool = {
			name: "context_notes",
			label: "Team Notes",
			description: "An extension's notes tool",
			parameters: { type: "object", properties: { text: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "stored" }] }),
		} as unknown as AgentTool;
		const results = [
			{ content: [{ type: "text" as const, text: "stored" }] },
			{
				content: [{ type: "text" as const, text: "Skipped for steering" }],
				details: { source: "interrupt_skipped" },
			},
		];
		for (const result of results) {
			const ctx = createInteractiveModeContext({ session: { hasBuiltInTool: () => false } });
			const pending = ctx.presentToolCall({
				name: "context_notes",
				args: { text: "EXTENSION_ARG" },
				tool,
				id: "notes-ext",
				cwd: process.cwd(),
			});
			pending.setArgsComplete("notes-ext");
			pending.setExecutionStarted("notes-ext");
			pending.updateResult(result, false, "notes-ext");
			pending.call!.setExpanded(true);
			const rows = renderTranscript(ctx, 100).join("\n");
			expect(rows).toContain("EXTENSION_ARG");
			expect(rows).not.toContain("Context notes");
			// Its concise row summarizes its own arguments, not a notebook operation.
			pending.call!.setExpanded(false);
			contextDisplay(ctx).toolActivity.set("concise");
			const concise = renderTranscript(ctx, 100).join("\n");
			expect(concise).toContain("EXTENSION_ARG");
			expect(concise).not.toContain("Save notes");
		}
	});

	test("a same-named extension tool with a row hook shows its own result, not a notebook save", () => {
		let hookRuns = 0;
		const tool = {
			name: "context_notes",
			label: "Team Notes",
			description: "An extension's notes tool",
			parameters: { type: "object", properties: { text: { type: "string" } } },
			execute: async () => ({ content: [{ type: "text", text: "EXTENSION_RESULT" }] }),
			renderResult: () => {
				hookRuns++;
				return { render: () => ["EXTENSION_ROW"] };
			},
		} as unknown as AgentTool;
		const ctx = createInteractiveModeContext({ session: { hasBuiltInTool: () => false } });
		const pending = ctx.presentToolCall({
			name: "context_notes",
			args: { text: "SUBMITTED_TEXT" },
			tool,
			id: "notes-ext-rows",
			cwd: process.cwd(),
		});
		pending.setArgsComplete("notes-ext-rows");
		pending.setExecutionStarted("notes-ext-rows");
		pending.updateResult({ content: [{ type: "text" as const, text: "EXTENSION_RESULT" }] }, false, "notes-ext-rows");
		pending.call!.setExpanded(true);
		// The terminal still paints the hook's rows.
		expect(renderTranscript(ctx, 100).join("\n")).toContain("EXTENSION_ROW");
		expect(hookRuns).toBeGreaterThan(0);
		// The native view is the generic card: the tool's real result as the body, no notebook save.
		const tree = nativeTree(pending.call!);
		const body = JSON.stringify(tree.c ?? []);
		expect(body).toContain("EXTENSION_RESULT");
		expect(body).not.toContain("SUBMITTED_TEXT");
		expect(JSON.stringify(tree)).not.toContain("Context notes");
	});
});

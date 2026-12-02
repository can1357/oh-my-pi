import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { recoverInlineSloppyEdit } from "../../src/session/inline-edit-recovery";
import { assistant } from "../helpers/session-dirs-3";

const payload = ["*** Edit File: src/a.ts", "*** Find", "const x = 1;", "*** Replace", "const x = 2;"].join("\n");

it("recoverInlineSloppyEdit lifts a stray payload out of prose into a synthetic edit tool call", () => {
	// Header bodies run to EOF, so trailing prose needs the explicit `*** End Patch` boundary.
	const message = assistant([{ type: "text", text: `Fixing the constant.\n\n${payload}\n*** End Patch\n\nDone.` }]);
	expect(recoverInlineSloppyEdit(message)).toBe(1);
	expect(message.content).toEqual([
		{ type: "text", text: "Fixing the constant.\n\n*** End Patch\n\nDone." },
		expect.objectContaining({ type: "toolCall", name: "edit", arguments: { input: payload }, rawBlock: payload }),
	]);
});

it.each<
	[
		string,
		AssistantMessage["content"],
		AssistantMessage["stopReason"],
		number,
		AssistantMessage["content"][number]["type"][],
	]
>([
	["drops a text block the payload fully occupied", [{ type: "text", text: payload }], "stop", 1, ["toolCall"]],
	["never executes a length-truncated payload", [{ type: "text", text: payload }], "length", 0, ["text"]],
	[
		"leaves a turn that already carries tool calls untouched",
		[
			{ type: "text", text: payload },
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
		],
		"stop",
		0,
		["text", "toolCall"],
	],
])("recoverInlineSloppyEdit %s", (_, content, stopReason, recovered, types) => {
	const message = assistant(content, { stopReason });
	expect(recoverInlineSloppyEdit(message)).toBe(recovered);
	expect(message.content.map(block => block.type)).toEqual(types);
});

import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { recoverInlineSloppyEdit } from "../../src/session/inline-edit-recovery";
import { assistant } from "../helpers/session-dirs-3";

const payload = ["@@:open src/a.ts", "@@:find", "const x = 1;", "@@:rep", "const x = 2;"].join("\n");

it.each(["@@:end", "*** End Patch"])("lifts a stray payload terminated by %s from prose into an edit call", end => {
	// The closing marker bounds the raw replacement; the marker and trailing prose stay outside the call.
	const message = assistant([{ type: "text", text: `Fixing the constant.\n\n${payload}\n${end}\n\nDone.` }]);
	expect(recoverInlineSloppyEdit(message)).toBe(1);
	expect(message.content).toEqual([
		{ type: "text", text: `Fixing the constant.\n\n${end}\n\nDone.` },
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
		"leaves an unclosed raw replacement inside prose untouched",
		[{ type: "text", text: `Fixing the constant.\n\n${payload}\n\nDone.` }],
		"stop",
		0,
		["text"],
	],
	[
		"does not recover retired Find/Replace instructions",
		[{ type: "text", text: "*** Edit File: src/a.ts\n*** Find\nold\n*** Replace\nnew" }],
		"stop",
		0,
		["text"],
	],
	[
		"keeps a colon payload inside a retired replacement inert",
		[
			{
				type: "text",
				text: `*** Begin Patch\n*** Edit File: src/old.ts\n*** Find\nold\n*** Replace\n${payload}\n*** End Patch`,
			},
		],
		"stop",
		0,
		["text"],
	],
	[
		"never executes a historical standalone hunk",
		[{ type: "text", text: "*** Edit File: src/a.ts\n*** Replace\n-old\n+new" }],
		"stop",
		0,
		["text"],
	],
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

import { expect, test } from "bun:test";
import { isUiNode, jsx } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { SecretObfuscator } from "../../../src/secrets/obfuscator";
import { printRows } from "../../../src/ui/print-rows";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { nativeShell } from "../../helpers/native-shell";
import { type FlowHooks, flowSuite, textComponent } from "./tool-flows";

/** The extension tool `framed` draws `call <q>` and an empty box as its result. */
export const flowHooks: FlowHooks = flow =>
	flow.tool?.renderCall
		? {
				mergeCallAndResult: flow.tool.mergeCallAndResult,
				renderCall: (args: never) => textComponent(`call ${(args as { q?: string }).q ?? "?"}`),
				renderResult: () => textComponent(""),
			}
		: undefined;

for (const id of ["mystery_tool", "custom", "extension-framed-merged", "bash-builtin-renderer-off"])
	flowSuite(id, flowHooks);

// A call is made outside its block's scope: left undisposed, the nodes its presenter built keep their
// paint caches subscribed to the theme for the life of the process, and the call with them.
test("disposing a call retires the nodes its presenter built", () => {
	const call = new ToolCall({ id: "gone", name: "unregistered-tool", args: {} });
	call.updateResult({ content: [{ type: "text", text: "output" }] }, false);
	const body = [call.view()?.body].flat().filter(isUiNode);
	expect(body.length).toBeGreaterThan(0);
	expect(body.some(node => node.disposed)).toBe(false);

	call.dispose();
	expect(body.every(node => node.disposed)).toBe(true);
});

test("tool args and result previews mask provider tokens before formatting or truncation", async () => {
	const obfuscator = new SecretObfuscator([], "K".repeat(43));
	const named = obfuscator.registerNamedSecret("service-key", "not-a-display-value");
	const args = { input: named, fallback: "$$C2FFEE$$", nested: { another: "$$D4CB00$$" } };
	const call = new ToolCall({ id: "redacted", name: "unregistered-tool", args, obfuscator: () => obfuscator });
	call.setArgsComplete();
	call.setExpanded(true);
	call.updateResult({ content: [{ type: "text", text: "Rejected $$B4DCEE$$" }] }, false);
	const ui = await nativeShell();
	await using _ = ui;
	ui.shell.transcript.append(() => jsx(ToolBlock, { call }));

	const native = JSON.stringify(ui.tree(ui.node("tool").id));
	expect(native).toContain("service-key");
	expect(native).not.toContain("C2FFEE");
	expect(native).not.toContain("B4DCEE");
	expect(native).not.toContain(named);

	const rows = stripEscapes(printRows(() => jsx(ToolBlock, { call }), 100).join("\n"));
	expect(rows).toContain("service-key");
	expect(rows).toContain("Rejected");
	expect(rows).not.toContain("B4DCEE");
	expect(rows).not.toContain("C2FFEE");
	expect(rows).not.toContain("D4CB00");
	expect(args.input).toBe(named);
});

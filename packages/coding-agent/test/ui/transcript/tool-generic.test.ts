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

test("a folded native tool discloses its latest body on demand, even after settling", async () => {
	await using ui = await nativeShell();
	const call = new ToolCall({
		id: "fold",
		name: "report",
		native: ui.shell.native,
		presenter: {
			result: result => ({
				head: { title: "Report" },
				preview: "none",
				body: jsx("text", { spans: [{ t: result.content[0]?.text ?? "" }] }),
			}),
		},
	});
	const block = ui.shell.transcript.append(() => ToolBlock({ call }));
	call.updateResult({ content: [{ type: "text", text: "partial" }] }, true);
	const tool = () => ui.node("tool");
	const toggle = (collapsed: boolean) => ui.send({ ev: "toggle", sf: ui.sf, id: tool().id, collapsed });
	expect(tool().p).toMatchObject({ title: "Report", collapsible: true, collapsed: true });
	expect(tool().c).toHaveLength(0);
	call.updateResult({ content: [{ type: "text", text: "final" }] }, false);
	call.seal();
	ui.shell.transcript.settle(block);
	expect(tool().c).toHaveLength(0);
	toggle(false);
	expect(ui.children(tool())[0]?.p.spans).toEqual([{ t: "final" }]);
	toggle(true);
	expect(tool().c).toHaveLength(0);
	call.setExpanded(true);
	expect(ui.children(tool())[0]?.p.spans).toEqual([{ t: "final" }]);
});

test("a visible folded preview stays mounted, including after tool activity is hidden and restored", async () => {
	await using ui = await nativeShell();
	const call = new ToolCall({
		id: "preview",
		name: "report",
		native: ui.shell.native,
		presenter: {
			call: () => ({ preview: { lines: 1 }, body: jsx("text", { spans: [{ t: "preview" }] }) }),
		},
	});
	ui.shell.transcript.append(() => ToolBlock({ call }));
	expect(ui.node("tool").p.collapsed).toBe(true);
	expect(ui.node("text").p.spans).toEqual([{ t: "preview" }]);
	call.setActivityVisible(false);
	expect(ui.node("tool").c).toHaveLength(0);
	call.setActivityVisible(true);
	expect(ui.node("text").p.spans).toEqual([{ t: "preview" }]);
});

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

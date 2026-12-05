/**
 * An answered `ask` card offers Change answer (`reanswer-ask`) in its head only when its host
 * runs the action, and a click there reaches that host; a form that answered nothing offers nothing.
 */
import { describe, expect, it, vi } from "bun:test";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { ASK_REANSWER_ACTION } from "../../../src/ui/tools/ask";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

const HTML = '<form><label><input type="radio" name="target" value="staging"> staging</label></form>';

const STAGING = [{ name: "target", question: "Which target?", answer: "staging" }];

function answered(args: object, onAction?: (act: string) => void, answers: object[] = STAGING): ToolCall {
	const call = new ToolCall({ id: "call-1", name: "ask", args, ...(onAction ? { onAction } : {}) });
	call.setArgsComplete();
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [{ type: "text", text: "User answers: staging" }],
			details: { answers },
		},
		false,
	);
	return call;
}

/** The card's `tool` node: its head actions, and a click on one as Tern sends it. */
function card(call: ToolCall): { tools: readonly { id: string }[] | undefined; click(act: string): boolean } {
	return createRoot(dispose => {
		const [node] = resolveChildren(() => ToolBlock({ call }))() as UiNode[];
		const props: Readonly<Record<string, unknown>> = node!.props();
		const tools = props.tools as readonly { id: string }[] | undefined;
		const handler = node!.handlers.onAction;
		dispose();
		return {
			tools,
			click: act => {
				if (!handler) return false;
				handler(act, { type: "action", key: "", act, mods: [] });
				return true;
			},
		};
	});
}

describe("ask card Change answer", () => {
	it("is offered with a host, and its click reaches the host", () => {
		const onAction = vi.fn();
		const shown = card(answered({ html: HTML }, onAction));
		expect(shown.tools?.map(tool => tool.id)).toEqual([ASK_REANSWER_ACTION]);
		expect(shown.click(ASK_REANSWER_ACTION)).toBe(true);
		expect(onAction).toHaveBeenCalledWith(ASK_REANSWER_ACTION, expect.anything());
	});

	it("is not offered without a host, and the card takes no actions then", () => {
		const shown = card(answered({ html: HTML }));
		expect(shown.tools).toBeUndefined();
		expect(shown.click(ASK_REANSWER_ACTION)).toBe(false);
	});

	it("is not offered for a form that answered nothing (no named control)", () => {
		const shown = card(answered({ html: "<form><p>Nothing to pick</p></form>" }, vi.fn(), []));
		expect(shown.tools).toBeUndefined();
	});
});

// A live tool card renders the model's intent, as a card rebuilt from the transcript does.
import { describe, expect, it } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, toolStart, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

function fixture() {
	const pendingTools = new Map<string, PendingTool>();
	const ctx = createInteractiveModeContext({
		pendingTools,
		session: { isStreaming: true },
		viewSession: { isStreaming: true, hasBuiltInTool: () => true, getToolByName: () => undefined },
	});
	/** The primary fact the card's head shows (bash: the intent, else the command). */
	const headTarget = () => pendingTools.get("tc-bash")!.call?.view()?.head?.target;
	return { controller: new EventController(ctx), headTarget, ctx };
}

// The executed args: the harness strips `i` before running the tool.
const start = (intent: string) => toolStart("tc-bash", "bash", { command: "ls -la" }, intent);

describe("EventController tool intent", () => {
	it("shows the intent on a card created by tool_execution_start", async () => {
		const { controller, headTarget, ctx } = fixture();
		await controller.handleEvent(start("Listing the working tree...: Which files have changed?"));
		expect(headTarget()).toContain("Listing the working tree...");
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith("Listing the working tree");
	});

	it("shows the latest thinking title until a tool intent replaces it", async () => {
		const { controller, ctx } = fixture();
		ctx.streaming = ctx.presentAssistant();
		const titles = {
			type: "thinking" as const,
			thinking: "Reading the config.\nComparing the two loaders.\n",
			titles: true,
		};
		await controller.syncAssistantMessage(assistantMessage([titles]));
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith("Comparing the two loaders");
		const args = { command: "ls -la", i: "Listing the working tree: Which files have changed?" };
		await controller.syncAssistantMessage(
			assistantMessage([titles, { type: "toolCall", id: "tc-bash", name: "bash", arguments: args }]),
		);
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith("Listing the working tree");
	});

	it("keeps the intent when tool_execution_start refreshes a streamed card", async () => {
		const { controller, headTarget, ctx } = fixture();
		const args = { command: "ls -la", i: "Listing the working tree: Which files have changed?" };
		ctx.streaming = ctx.presentAssistant();
		await controller.syncAssistantMessage(
			assistantMessage([{ type: "toolCall", id: "tc-bash", name: "bash", arguments: args }]),
		);
		expect(headTarget()).toContain("Listing the working tree");
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith("Listing the working tree");
		await controller.handleEvent(start(args.i));
		expect(headTarget()).toContain("Listing the working tree");
	});
});

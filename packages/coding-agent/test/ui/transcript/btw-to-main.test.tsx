/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isUiNode } from "@oh-my-pi/pi-tui";
import { type MessageFaceEnv, messageFace } from "../../../src/modes/interactive/messages";
import { BTW_INJECT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/index";
import { nodeText } from "../../helpers/btw-ui";
import { showInAsideCard } from "../../../src/ui/transcript/btw-aside";

const env: MessageFaceEnv = {
	expanded: () => true,
	activityVisible: () => true,
	advisorCollapsedLines: () => 0,
	renderer: () => undefined,
	onRenderError: () => {},
	imageLinks: () => undefined,
	audioFile: () => undefined,
	skillPath: () => undefined,
	actions: () => false,
	hour12: () => undefined,
	promptZones: () => false,
	magicKeywords: () => [],
	onUserAction: () => {},
};

function requestText(message: AgentMessage): string {
	const node = messageFace(message, env)?.face();
	if (!isUiNode(node)) throw new Error("Expected a request card");
	return nodeText(node, 80);
}

describe("a /btw request in main's transcript", () => {
	it("reads as `btw → main` behind the side answer's rail, not as a user bubble", () => {
		const message: AgentMessage = {
			role: "custom",
			customType: BTW_INJECT_MESSAGE_TYPE,
			content: "Also add the new arrivals.",
			display: true,
			attribution: "user",
			timestamp: 1,
		};
		const text = requestText(message);
		const rows = text.split("\n").filter(row => row.trim());
		expect(text).toContain("Also add the new arrivals.");
		for (const row of rows) expect(row.startsWith("▎")).toBe(true);
	});

	it("draws nothing while an aside card on screen shows it, and draws once that card is gone", () => {
		const message: AgentMessage = {
			role: "custom",
			customType: BTW_INJECT_MESSAGE_TYPE,
			content: [
				{ type: "text", text: "Compare these layouts." },
				{ type: "image", mimeType: "image/png", data: "YQ==" },
				{ type: "image", mimeType: "image/png", data: "Yg==" },
			],
			display: true,
			attribution: "user",
			timestamp: 1,
		};
		let onScreen = true;
		showInAsideCard(message, () => onScreen);
		expect(messageFace(message, env)).toBeUndefined();
		// A rebuild dropped the card: the request must still show in main's transcript.
		onScreen = false;
		const text = requestText(message);
		expect(text).toContain("btw → main · 2 images");
		expect(text).toContain("Compare these layouts.");
	});
});

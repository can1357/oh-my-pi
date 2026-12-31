/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type MessageFaceEnv, messageFace } from "../../../src/modes/interactive/messages";
import { BTW_INJECT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/index";
import { nodeText } from "../../helpers/btw-ui";
import { forgetAsideCard, showInAsideCard } from "../../../src/ui/transcript/btw-aside";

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
		// The btw face reads nothing from the environment.
		const face = messageFace(message, {} as MessageFaceEnv);
		if (!face) throw new Error("Expected a face");
		const text = nodeText(face.face() as never, 80);
		const rows = text.split("\n").filter(row => row.trim());
		expect(text).toContain("Also add the new arrivals.");
		for (const row of rows) expect(row.startsWith("▎")).toBe(true);
		// Persisted or worker-supplied fields are unknown: invalid values neither label nor suppress the request.
		const persisted = { ...message, details: { agent: { name: "Worker" }, asideId: 7 } } as AgentMessage;
		const persistedFace = messageFace(persisted, {} as MessageFaceEnv);
		if (!persistedFace) throw new Error("Expected a face");
		expect(nodeText(persistedFace.face() as never, 80)).toContain("btw → main");
	});

	it("draws nothing while an aside card on screen shows it, and draws once that card is gone", () => {
		const message: AgentMessage = {
			role: "custom",
			customType: BTW_INJECT_MESSAGE_TYPE,
			content: "Also update the changelog.",
			display: true,
			attribution: "user",
			timestamp: 1,
		};
		const transcript = {};
		let onScreen = true;
		showInAsideCard(transcript, "aside-1", () => onScreen);
		expect(messageFace(message, {} as MessageFaceEnv, undefined, transcript)).toBeDefined();
		// The card that shows it is matched by the id the request carries, also across a worker's copy of it.
		const carried = { ...message, details: { asideId: "aside-1" } } as AgentMessage;
		expect(messageFace(carried, {} as MessageFaceEnv, undefined, transcript)).toBeUndefined();
		expect(messageFace({ ...carried } as AgentMessage, {} as MessageFaceEnv, undefined, transcript)).toBeUndefined();
		// Another transcript (e.g. Rewind) does not carry the card, so it still draws the saved request.
		expect(messageFace(carried, {} as MessageFaceEnv, undefined, {})).toBeDefined();
		expect(messageFace(carried, {} as MessageFaceEnv)).toBeDefined();
		// A rebuild dropped the card: the request must still show in main's transcript.
		onScreen = false;
		expect(messageFace(carried, {} as MessageFaceEnv, undefined, transcript)).toBeDefined();
		// Prove the link is active again before forgetting it; the final assertion fails if forgetting does nothing.
		onScreen = true;
		expect(messageFace(carried, {} as MessageFaceEnv, undefined, transcript)).toBeUndefined();
		forgetAsideCard(transcript, "aside-1");
		expect(messageFace(carried, {} as MessageFaceEnv, undefined, transcript)).toBeDefined();
	});
});

import { describe, expect, it } from "bun:test";
import { convertToLlm, normalizeCustomMessagePayload } from "@oh-my-pi/pi-coding-agent/session/messages";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

describe("bare custom_message recovery", () => {
	it("drops poisoned custom messages and legacy bare entries", () => {
		expect(convertToLlm(JSON.parse(`[{"role":"custom","timestamp":1,"customType":"x","display":false}]`))).toEqual(
			[],
		);
		const entries = JSON.parse(
			`[{"type":"custom_message","id":"1","parentId":null,"timestamp":"2026-07-02T00:00:00.000Z","attribution":"agent"}]`,
		);
		expect(buildSessionContext(entries).messages).toEqual([]);
	});

	it("normalizes nullish custom message fields before persistence", () => {
		const session = SessionManager.inMemory();
		const malformed = JSON.parse("{}");
		const id = session.appendCustomMessageEntry(
			malformed.customType,
			malformed.content,
			malformed.display,
			undefined,
			malformed.attribution,
		);
		expect(session.getBranch().find(entry => entry.id === id)).toMatchObject({
			type: "custom_message",
			customType: "custom-message",
			content: "",
			display: false,
			attribution: "agent",
		});
	});

	it("treats a bare string payload as visible custom message content", () => {
		expect(normalizeCustomMessagePayload("some warning")).toEqual({
			customType: "custom-message",
			content: "some warning",
			display: true,
			attribution: "agent",
		});
	});
});

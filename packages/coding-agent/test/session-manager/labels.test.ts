import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

function threeMessages() {
	const session = SessionManager.inMemory();
	const ids = ["hello", "hi", "followup"].map((content, i) =>
		session.appendMessage({ role: "user", content, timestamp: i + 1 }),
	);
	return { session, ids };
}

describe("SessionManager labels", () => {
	it("records label entries; last label wins and undefined clears", () => {
		const { session, ids } = threeMessages();
		expect(session.getLabel(ids[0])).toBeUndefined();
		const labelId = session.appendLabelChange(ids[0], "first");
		expect(session.getEntry(labelId)).toMatchObject({ type: "label", targetId: ids[0], label: "first" });
		session.appendLabelChange(ids[0], "second");
		expect(session.getLabel(ids[0])).toBe("second");
		session.appendLabelChange(ids[0], undefined);
		expect(session.getLabel(ids[0])).toBeUndefined();
	});

	it("exposes labels on tree nodes but not in the LLM context", () => {
		const { session, ids } = threeMessages();
		session.appendLabelChange(ids[0], "start");
		session.appendLabelChange(ids[1], "response");
		const root = session.getTree().find(n => n.entry.id === ids[0]);
		expect(root?.label).toBe("start");
		expect(root?.children.find(n => n.entry.id === ids[1])?.label).toBe("response");
		expect(session.buildSessionContext().messages).toHaveLength(3);
	});

	it("createBranchedSession keeps only labels on the branch path", () => {
		const { session, ids } = threeMessages();
		for (const [i, id] of ids.entries()) session.appendLabelChange(id, `l${i}`);
		session.createBranchedSession(ids[1], "rewind");
		expect(ids.map(id => session.getLabel(id))).toEqual(["l0", "l1", undefined]);
	});

	it("throws when labeling a non-existent entry", () => {
		expect(() => SessionManager.inMemory().appendLabelChange("nope", "x")).toThrow("Entry nope not found");
	});
});

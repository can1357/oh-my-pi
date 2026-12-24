import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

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
		session.createBranchedSession(ids[1]);
		expect(ids.map(id => session.getLabel(id))).toEqual(["l0", "l1", undefined]);
	});

	it.each([
		{ name: "a label", labels: ["x"] },
		{ name: "two consecutive labels", labels: ["x", "y"] },
	])("createBranchedSession keeps the history before $name, also after a reopen", async ({ labels }) => {
		const dir = TempDir.createSync("omp-labels-");
		try {
			const session = SessionManager.create(dir.path(), dir.join("sessions"));
			const append = (content: string) => session.appendMessage({ role: "user", content, timestamp: 1 });
			append("u1");
			const labelled = append("a1");
			for (const label of labels) session.appendLabelChange(labelled, label);
			const child = append("u2");
			const leaf = append("a2");
			const source = session.getEntry(child);
			const sourceParent = source?.parentId;

			const file = session.createBranchedSession(leaf);
			if (!file) throw new Error("Expected a branch file");
			await session.flush();
			const reopened = await SessionManager.open(file);
			for (const manager of [session, reopened]) {
				expect(
					manager.buildSessionContext().messages.map(message => "content" in message && message.content),
				).toEqual(["u1", "a1", "u2", "a2"]);
				expect(manager.getLabel(labelled)).toBe(labels.at(-1));
			}
			// The source's own entry still hangs off its label.
			expect(source?.parentId).toBe(sourceParent);
			await reopened.close();
			await session.close();
		} finally {
			await dir.remove();
		}
	});

	it("createBranchedSession keeps the turns a compaction kept from a label on", () => {
		const { session, ids } = threeMessages();
		const label = session.appendLabelChange(ids[0], "x");
		const kept = session.appendMessage({ role: "user", content: "kept", timestamp: 4 });
		session.appendCompaction("summary", undefined, label, 100);
		const leaf = session.appendMessage({ role: "user", content: "later", timestamp: 5 });
		const contents = () =>
			session.buildSessionContext().messages.flatMap(message => ("content" in message ? [message.content] : []));
		expect(contents()).toContain("kept");

		session.createBranchedSession(leaf);
		expect(session.getEntry(kept)).toBeDefined();
		expect(contents()).toContain("kept");
	});

	it("createBranchedSession keeps the turns after a provider compaction that ends at a label", () => {
		const { session, ids } = threeMessages();
		const label = session.appendLabelChange(ids[2], "x");
		session.appendMessage({ role: "user", content: "sent while compacting", timestamp: 4 });
		session.appendCompaction("summary", undefined, "", 100, {
			preserveData: { anthropicCompaction: { provider: "anthropic", content: "summary", exactTail: true } },
			providerReplayThroughEntryId: label,
		});
		const leaf = session.appendMessage({ role: "user", content: "later", timestamp: 5 });
		const contents = () =>
			session.buildSessionContext().messages.flatMap(message => ("content" in message ? [message.content] : []));
		expect(contents()).toEqual(["sent while compacting", "later"]);

		session.createBranchedSession(leaf);
		expect(contents()).toEqual(["sent while compacting", "later"]);
	});

	it("createBranchedSession roots the branch at the first entry after a leading label", () => {
		const { session, ids } = threeMessages();
		session.resetLeaf();
		session.appendLabelChange(ids[0], "off-branch");
		const root = session.appendMessage({ role: "user", content: "new root", timestamp: 4 });
		session.createBranchedSession(root);
		expect(session.getEntry(root)?.parentId).toBeNull();
	});

	it("throws when labeling a non-existent entry", () => {
		expect(() => SessionManager.inMemory().appendLabelChange("nope", "x")).toThrow("Entry nope not found");
	});
});

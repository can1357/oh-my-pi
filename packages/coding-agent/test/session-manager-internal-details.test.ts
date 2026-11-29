// Explicit-allowlist guard: only INTERNAL_DETAILS_FIELDS are stripped from persisted custom message details.
import { describe, expect, it } from "bun:test";
import { stripInternalDetailsFields } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const skillDetails = { name: "foo", path: "/s.md", args: "bar", lineCount: 10 };

function persistedDetails(details: Record<string, unknown>): unknown {
	const session = SessionManager.inMemory();
	const id = session.appendCustomMessageEntry("skill-prompt", "skill body", true, details, "user");
	const entry = session.getBranch().find(e => e.id === id);
	if (entry?.type !== "custom_message") throw new Error(`Expected custom_message entry, got ${entry?.type}`);
	return entry.details;
}

describe("SessionManager.appendCustomMessageEntry internal details", () => {
	it("strips allowlisted __queueChipText and keeps every other field", () => {
		const details = persistedDetails({ ...skillDetails, __queueChipText: "omp-cmd-1-0" });
		expect(details).toEqual(skillDetails);
		expect(Object.hasOwn(details as object, "__queueChipText")).toBe(false);
	});

	it("preserves __-prefixed fields outside the allowlist", () => {
		const details = { ...skillDetails, __future_field: "preserve-me" };
		expect(persistedDetails(details)).toEqual(details);
	});

	it.each([undefined, null, "string"])("stripInternalDetailsFields passes non-object %p through", value => {
		expect(stripInternalDetailsFields(value as undefined)).toBe(value as undefined);
	});
});

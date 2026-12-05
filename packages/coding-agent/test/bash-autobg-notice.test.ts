/**
 * Regression test for ZYS-13430: a bash call promoted to a background job is still running, so its
 * notice must never claim it was killed. The timeout is the caller's deadline, a limit the job may
 * still reach, not an outcome that already happened.
 */
import { describe, expect, it } from "bun:test";
import { formatBackgroundNotice } from "../src/tools/details/bash";

const KILLED = /\bkilled\b/i;

describe("bash auto-background notice (ZYS-13430)", () => {
	it("describes a running job as still running and names the caller deadline", () => {
		const notice = formatBackgroundNotice("bg_3", 280);
		expect(notice).not.toMatch(KILLED);
		expect(notice).toContain("still running");
		expect(notice).toContain("caller deadline 280s");
	});

	it("never claims a kill when the call left the foreground early", () => {
		const notice = formatBackgroundNotice("bg_3", 180, "incoming message");
		expect(notice).not.toMatch(KILLED);
		expect(notice).toContain("incoming message");
		expect(notice).toContain("caller deadline 180s");
	});

	it("keeps the deadline-less form free of kill language", () => {
		const notice = formatBackgroundNotice("bg_4", undefined);
		expect(notice).not.toMatch(KILLED);
		expect(notice).toContain("no deadline");
	});

	it("keeps the job-id prefix the transcript renderer matches", () => {
		expect(formatBackgroundNotice("bg_3", 280).startsWith("[backgrounded as bg_3")).toBe(true);
	});
});

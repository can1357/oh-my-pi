// Delivered-prefix fingerprints decide whether a changed primary history forces a full advisor
// replay. A clone differing only in unrendered fields must stay incremental; a change to any
// rendered field must replay. Consecutive user messages fold into one block, so `seed-body-001`
// (never mutated) appearing in the last prompt proves the whole history was re-rendered.
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { spillUrl } from "@oh-my-pi/pi-utils";
import { advisorHarness, custom, entry, user } from "../helpers/tcodingagen25";

describe("delivered-prefix fingerprint", () => {
	it.each<[string, AgentMessage, Record<string, unknown>, boolean]>([
		["a timestamp-only clone", user("seed-body-000"), { timestamp: 999999 }, false],
		[
			"content rewritten to a shaken placeholder",
			user("seed-body-000"),
			{ content: `[shaken ~10 tokens — recover: ${spillUrl(1)} (region 1)]` },
			true,
		],
		[
			"a custom.display flip (folding gate)",
			custom("tool-command-mount-notice", "seed-body-000", { display: true }),
			{ display: false },
			true,
		],
		[
			"a bashExecution.command change",
			entry("bashExecution", { command: "ls -la" }),
			{ command: "ls -la /tmp" },
			true,
		],
		[
			"a compaction summary rewrite",
			entry("compactionSummary", { summary: "seed summary" }),
			{ summary: "rewritten summary" },
			true,
		],
	])("replacing a delivered message with %s replays fully: %p", async (_label, first, change, full) => {
		const h = advisorHarness({ messages: [first, user("seed-body-001", 2)] });
		await h.review();
		h.messages[0] = { ...h.messages[0], ...change } as AgentMessage;
		await h.review(user("tail-body-002", 3));
		expect(h.sent().includes("seed-body-001")).toBe(full);
	});
});

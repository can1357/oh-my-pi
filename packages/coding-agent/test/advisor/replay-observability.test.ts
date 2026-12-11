// Full-transcript replays force the provider to re-prefill from the system prompt. Every reset
// path must emit a structured debug event, and the delivered-prefix path reports which message
// diverged and which fields changed, so production replay storms stay diagnosable.
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import { AdvisorOutputQuarantinedError } from "../../src/advisor/runtime";
import { advisorHarness, settleUntil, user } from "../helpers/tcodingagen25";

let debugSpy: Mock<typeof logger.debug>;
beforeEach(() => {
	debugSpy = spyOn(logger, "debug").mockImplementation(() => {});
});
afterEach(() => debugSpy.mockRestore());

const debugEvent = (message: string) => debugSpy.mock.calls.find(([logged]) => logged === message)?.[1];
const resetReasons = () =>
	debugSpy.mock.calls
		.filter(([message]) => message === "advisor context reset")
		.map(([, details]) => (details as { reason: string }).reason);

describe("advisor context reset observability", () => {
	it("logs the diverging message and differing fields when the delivered prefix changes", async () => {
		const h = advisorHarness({ messages: ["turn one body", "turn two body"] });
		await h.review();
		h.messages[0] = user("turn one body EDITED", 1);
		await h.review("turn three body");

		expect(debugEvent("advisor delivered prefix changed")).toMatchObject({
			index: 0,
			differingFields: expect.arrayContaining(["content"]),
		});
		expect(resetReasons()).toContain("delivered-prefix-changed");
	});

	it("logs the caller-supplied reason on external reset", () => {
		advisorHarness().runtime.reset("auto-compaction");
		expect(resetReasons()).toContain("auto-compaction");
	});

	it("logs quarantine reset reasons while preserving the retry limit", async () => {
		const h = advisorHarness({
			prompt: () => {
				throw new AdvisorOutputQuarantinedError("quarantined");
			},
		});
		h.turn();
		await settleUntil(() => resetReasons().includes("quarantine-recovery"));
		h.turn();
		await settleUntil(() => resetReasons().includes("quarantine-retry-exhausted"));
		expect(h.resets).toBe(2);
		expect(h.failures).toHaveLength(1);
		expect(h.failures[0]).toBeInstanceOf(AdvisorOutputQuarantinedError);
	});
});

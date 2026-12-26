/** Duration-limited loop modes arm and disarm the status-line clock while idle. */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const NOW = 1_000_000_000_000;

function durationLoop() {
	return {
		state: "waiting" as const,
		limit: { kind: "duration" as const, durationMs: 60_000, deadlineMs: NOW + 60_000 },
	};
}

describe("status-line clock mode synchronization", () => {
	it("starts the clock when an idle duration loop begins", () => {
		vi.useFakeTimers({ now: NOW });
		spyOn(statusLineHost, "getSettings").mockReturnValue(bar([]));
		const line = statusLine(statusSession());
		const first = line.facts().now;

		line.setModes({ loop: durationLoop() });
		vi.advanceTimersByTime(2_000);

		expect(line.facts().now - first).toBe(2_000);
	});

	it("stops the clock when an idle duration loop ends", () => {
		vi.useFakeTimers({ now: NOW });
		spyOn(statusLineHost, "getSettings").mockReturnValue(bar(["time"]));
		const line = statusLine(statusSession());
		line.setModes({ loop: durationLoop() });
		line.previewSettings(bar([]));
		const stoppedAt = line.facts().now;

		line.setModes({ loop: undefined });
		vi.advanceTimersByTime(2_000);

		expect(line.facts().now).toBe(stoppedAt);
	});
});

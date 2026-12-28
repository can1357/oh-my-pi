import { afterEach, expect, it, vi } from "bun:test";
import {
	SPACE_HOLD_MECHANICAL_RUN,
	SPACE_HOLD_RELEASE_MS,
	SpaceHoldGesture,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/space-hold";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("SpaceHoldGesture keeps the hold when starting it blocks the loop just past the release window", () => {
	let clock = 0;
	vi.useFakeTimers();
	vi.spyOn(performance, "now").mockImplementation(() => clock);
	const advance = (ms: number) => {
		clock += ms;
		vi.advanceTimersByTime(ms);
	};
	const events: string[] = [];
	const gesture = new SpaceHoldGesture(() => {});
	gesture.handler = {
		enabled: () => true,
		onStart() {
			events.push("start");
			// Opening the microphone blocks synchronously; due timers run before the queued repeats.
			advance(SPACE_HOLD_RELEASE_MS + 30);
		},
		onEnd() {
			events.push("end");
		},
	};
	const repeat = (presses: number) => {
		for (let i = 0; i < presses; i++) {
			gesture.process("space", 1);
			advance(33); // key-repeat gap
		}
	};

	repeat(SPACE_HOLD_MECHANICAL_RUN + 2);
	expect(events).toEqual(["start"]);
	repeat(5);
	expect(events).toEqual(["start"]);
	advance(SPACE_HOLD_RELEASE_MS + 1);
	expect(events).toEqual(["start", "end"]);
});

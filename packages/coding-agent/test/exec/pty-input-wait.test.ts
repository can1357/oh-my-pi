import { describe, expect, it } from "bun:test";
import {
	createPtyInputWaitDetector,
	PTY_INPUT_WAIT_POLLS,
	PTY_PROMPT_QUIET_MS,
} from "@oh-my-pi/pi-coding-agent/exec/pty-input-wait";

function harness(initial: { native?: boolean; cursor?: boolean } = {}) {
	let time = 0;
	let native = initial.native;
	let cursor = initial.cursor ?? false;
	const detector = createPtyInputWaitDetector(
		{ awaitsInput: () => native },
		{ cursorAfterText: () => cursor },
		{ now: () => time },
	);
	return {
		detector,
		advance(ms: number): void {
			time += ms;
		},
		setNative(value: boolean | undefined): void {
			native = value;
		},
		setCursor(value: boolean): void {
			cursor = value;
		},
	};
}

describe("PTY input-wait detector", () => {
	it("reports a native wait only after the poll streak", () => {
		const { detector } = harness({ native: true });
		for (let i = 1; i < PTY_INPUT_WAIT_POLLS; i++) expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBe(true);
		expect(detector.poll()).toBeUndefined();
		expect(detector.waiting).toBe(true);
	});
});

describe("PTY input-wait fallback", () => {
	it("ignores the cursor when the native session says it is not waiting", () => {
		const { detector, advance, setCursor } = harness({ native: false, cursor: true });
		advance(PTY_PROMPT_QUIET_MS * 2);
		setCursor(true);
		expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBeUndefined();
		expect(detector.waiting).toBe(false);
	});

	it("requires silence and the cursor after text where the OS cannot tell", () => {
		const { detector, advance } = harness({ cursor: true });
		advance(PTY_PROMPT_QUIET_MS - 1);
		expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBeUndefined();
		expect(detector.waiting).toBe(false);

		advance(1);
		expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBe(true);
		expect(detector.waiting).toBe(true);
	});

	it("treats a cursor at the start of the line as not waiting", () => {
		const { detector, advance } = harness({ cursor: false });
		advance(PTY_PROMPT_QUIET_MS * 3);
		expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBeUndefined();
		expect(detector.waiting).toBe(false);
	});
});

describe("PTY input-wait transitions", () => {
	it("ends the wait when output resumes", () => {
		const { detector, advance } = harness({ cursor: true });
		advance(PTY_PROMPT_QUIET_MS);
		expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBe(true);

		detector.output();
		expect(detector.poll()).toBe(false);
		expect(detector.waiting).toBe(false);

		advance(PTY_PROMPT_QUIET_MS);
		expect(detector.poll()).toBeUndefined();
		expect(detector.poll()).toBe(true);
	});

	it("fails closed when the native session or screen throws", () => {
		const detector = createPtyInputWaitDetector(
			{
				awaitsInput: () => {
					throw new Error("gone");
				},
			},
			{
				cursorAfterText: () => {
					throw new Error("gone");
				},
			},
			{ now: () => 0 },
		);
		expect(detector.poll()).toBeUndefined();
		expect(detector.waiting).toBe(false);
	});
});

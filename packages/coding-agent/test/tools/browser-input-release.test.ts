import { expect, test } from "bun:test";
import { clickAt, pressKey } from "@oh-my-pi/pi-coding-agent/tools/browser/interactions";
import type { Page } from "puppeteer-core";

/** A page whose keyboard records what is sent; `up` decides how each release settles. */
function recordingPage(up: (key: string) => Promise<void>): { page: Page; sent: string[] } {
	const sent: string[] = [];
	const keyboard = {
		down: async (key: string) => {
			sent.push(`down:${key}`);
		},
		up: (key: string) => {
			sent.push(`up:${key}`);
			return up(key);
		},
	};
	return { page: { keyboard } as unknown as Page, sent };
}

test("pressKey releases the modifier when releasing the key fails", async () => {
	const { page, sent } = recordingPage(async key => {
		if (key === "a") throw new Error("Session closed");
	});
	await expect(pressKey(page, "Shift+a")).rejects.toThrow("Session closed");
	expect(sent).toEqual(["down:Shift", "down:a", "up:a", "up:Shift"]);
});

test("pressKey sends the remaining releases at once on an abort during an unanswered release, then fails", async () => {
	const pending = Promise.withResolvers<void>();
	const { page, sent } = recordingPage(key => (key === "a" ? pending.promise : Promise.resolve()));
	const controller = new AbortController();
	const pressing = pressKey(page, "Shift+a", undefined, controller.signal).catch((reason: unknown) => reason);
	for (let i = 0; i < 10 && !sent.includes("up:a"); i++) await Promise.resolve();
	expect(sent).toEqual(["down:Shift", "down:a", "up:a"]);
	controller.abort();
	expect(await pressing).toMatchObject({ name: "AbortError" });
	expect(sent).toEqual(["down:Shift", "down:a", "up:a", "up:Shift"]);
});

test("clickAt presses without waiting for the pointer move, which a frameless tab answers only once a press flushes it", async () => {
	const sent: string[] = [];
	const moved = Promise.withResolvers<void>();
	const mouse = {
		move: (x: number, y: number) => {
			sent.push(`move:${x},${y}`);
			return moved.promise;
		},
		down: async () => {
			sent.push("down");
			moved.resolve();
		},
		up: async () => {
			sent.push("up");
		},
	};
	await clickAt({ mouse } as unknown as Page, 80, 40);
	expect(sent).toEqual(["move:80,40", "down", "up"]);
});

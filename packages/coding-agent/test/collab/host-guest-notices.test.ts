/**
 * Contract: a guest sees the warning the host terminal draws when a retry fallback switches the host's model, as the
 * same text. No wire event carries `retry_fallback_applied`, so the host sends that text to guests as a `warning`
 * notice without a source, which a guest draws as the host does. The session never gets the notice: the host
 * terminal would draw the warning a second time. The terminal draws nothing for `retry_fallback_succeeded`, so
 * guests are told nothing for it.
 */
import { afterEach, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	await cleanupCollab();
});

/** The notices a guest was sent besides the room's own (`collab`) and the test's closing one. */
const fallbackNotices = (frames: CollabFrame[]) =>
	frames.flatMap(frame =>
		frame.t === "event" &&
		frame.event.type === "notice" &&
		frame.event.source !== "collab" &&
		frame.event.source !== "test"
			? [frame.event]
			: [],
	);
const welcomed = (frames: CollabFrame[]) => frames.some(frame => frame.t === "welcome");
const closed = (frames: CollabFrame[]) =>
	frames.some(frame => frame.t === "event" && frame.event.type === "notice" && frame.event.source === "test");

it("tells every guest what the host terminal says when a retry fallback switches models, and nothing when it succeeds", async () => {
	installInMemoryRelay();
	const { ctx, seen, emit } = hostFixture();
	const { join } = await startHost(ctx);
	const phone = join("phone");
	const laptop = join("laptop");
	await waitFor(() => welcomed(phone.frames) && welcomed(laptop.frames), "the guests were not welcomed");

	emit({
		type: "retry_fallback_applied",
		from: "anthropic/claude-sonnet-4-5:high",
		fromLabel: "anthropic/claude-sonnet-4-5 · high",
		to: "openai/gpt-5.5:max",
		toLabel: "openai/gpt-5.5 · xhigh",
		role: "default",
		reason: "Request failed: 503 overloaded\n\u001b[31mtry later\u001b[0m",
	});
	emit({ type: "retry_fallback_succeeded", model: "openai/gpt-5.5:xhigh", role: "default" });
	// A guest gets frames in the order they were sent: once this one is there, anything sent for the events above is.
	ctx.session.emitNotice("info", "end of the fallback events", "test");
	await waitFor(() => closed(phone.frames) && closed(laptop.frames), "a guest did not get the closing notice");

	// The reason is the sanitized one-line preview the terminal draws, not the raw provider text.
	const warning = {
		type: "notice",
		level: "warning",
		message:
			"Fallback: anthropic/claude-sonnet-4-5 · high -> openai/gpt-5.5 · xhigh\nRequest failed: 503 overloaded try later",
	} as const;
	expect(fallbackNotices(phone.frames)).toStrictEqual([warning]);
	expect(fallbackNotices(laptop.frames)).toStrictEqual([warning]);
	expect(seen.notices.filter(notice => notice.includes("Fallback"))).toEqual([]);
}, 20_000);

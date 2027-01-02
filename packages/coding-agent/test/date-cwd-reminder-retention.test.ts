import { describe, expect, it } from "bun:test";
import type { Message } from "@oh-my-pi/pi-ai";
import { DateCwdReminderInjector, renderDateCwdReminder } from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { createAssistantMessage as ai } from "./helpers/agent-session-setup";
import { liveAfterGc } from "./helpers/gc";

const D14 = "2026-08-14";
const D15 = "2026-08-15";

const send = (injector: DateCwdReminderInjector, messages: Message[], date: string) =>
	injector.transform({ systemPrompt: ["system"], messages }, date, "/work").messages;

const summary = (text: string, timestamp: number): Message => ({
	role: "user",
	content: [
		{ type: "text", text },
		{ type: "image", data: "frame".repeat(1000), mimeType: "image/png" },
	],
	timestamp,
});

describe("DateCwdReminderInjector retention", () => {
	it("lets go of the first messages of compacted-away conversations", async () => {
		const injector = new DateCwdReminderInjector();
		const refs: WeakRef<object>[] = [];
		// A separate frame, so no local of this test keeps a request's messages alive.
		const compact = (round: number): void => {
			const first = summary(`summary ${round}`, round);
			refs.push(new WeakRef(first), new WeakRef(send(injector, [first], D14)[0]!));
		};
		for (let round = 1; round <= 6; round++) compact(round);

		// The conservative stack scan can pin the most recently dropped message and its copy.
		expect(await liveAfterGc(refs)).toBeLessThanOrEqual(2);
		// Reading the injector here keeps it alive through the collections above.
		expect(send(injector, [summary("summary 6", 6)], D14)[0]?.content).toHaveLength(3);
	});

	it("sends a live conversation the same bytes every turn, also from freshly allocated copies", () => {
		const injector = new DateCwdReminderInjector();
		const history = (): Message[] => [summary("first", 1), { ...ai("done"), timestamp: 2 }];
		const kept = history();
		const sent = JSON.stringify(send(injector, kept, D14));

		expect(JSON.stringify(send(injector, kept, D14))).toBe(sent);
		expect(JSON.stringify(send(injector, history(), D14))).toBe(sent);
		expect(JSON.stringify(send(injector, history(), D14))).toBe(sent);
	});

	it("keeps the first reminder of a first turn re-created under a new timestamp after the date changed", () => {
		const injector = new DateCwdReminderInjector();
		const reply: Message = { ...ai("done"), timestamp: 2 };
		const first = send(injector, [summary("bootstrap", 1), reply], D14);
		const next: Message = { role: "user", content: "next", timestamp: 3 };
		const after = send(injector, [summary("bootstrap", 4), reply, next], D15);

		expect(after[0]?.content).toEqual(first[0]!.content);
		expect(after[2]?.content).toBe(`${renderDateCwdReminder(D15, "/work")}\n\nnext`);
	});
});

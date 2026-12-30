import { describe, expect, it } from "bun:test";
import type { Context, Model, SimpleStreamOptions, UserMessage } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { PersistentThinking } from "@oh-my-pi/pi-coding-agent/session/persistent-thinking";

const model = getBundledModel("openai-codex", "gpt-6.3-astra");
const persistent: SimpleStreamOptions = { reasoning: Effort.Persistent, sessionId: "root" };
const start = Date.UTC(2026, 11, 10, 4);
const hour = 3_600_000;
const user = (timestamp: number): UserMessage => ({ role: "user", timestamp, content: "Keep watching the deployment" });
const first: Context = { messages: [user(start)] };
const extended: Context = { messages: [...first.messages, user(start + 1_000)] };

function times(context: Context): string[] {
	return context.messages.flatMap(message => {
		if (message.role !== "developer" || typeof message.content !== "string") return [];
		return message.content.match(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g) ?? [];
	});
}

describe("Persistent turn controls", () => {
	it("keeps retries and earlier requests byte-stable, renews from the actual wake, and restores the deadline after compaction", () => {
		const mode = new PersistentThinking({ root: true });
		const send = (context: Context, now: number) => mode.transform(context, model, persistent, start, now);
		const initial = send(first, start + 500);
		expect(times(initial)).toEqual(["2026-12-10T04:00:00.500Z", "2026-12-11T04:00:00.000Z"]);
		expect(send(first, start + 3_000)).toEqual(initial);
		const next = send(extended, start + 11 * hour);
		expect(next.messages.slice(0, initial.messages.length)).toEqual(initial.messages);
		expect(mode.replayPrefix(extended.messages, 2, model)).toEqual([...initial.messages, extended.messages[1]!]);
		expect(times(next)).toEqual([...times(initial), "2026-12-10T15:00:00.000Z"]);
		const wake = start + 26 * hour;
		const renewed = send({ messages: [...extended.messages, user(wake)] }, wake);
		expect(times(renewed)).toEqual([...times(next), "2026-12-11T06:00:00.000Z", "2026-12-12T06:00:00.000Z"]);
		const compacted = send({ messages: [user(wake)] }, wake + 1_000);
		expect(times(compacted)).toEqual(["2026-12-11T06:00:01.000Z", "2026-12-12T06:00:00.000Z"]);
		expect(first.messages).toEqual([user(start)]);
	});

	it("honors a fixed catalog budget across requests and gives a new run a fresh deadline", () => {
		const mode = new PersistentThinking({ root: true });
		const fixed: Model = { ...model, persistentTurnBudget: { budgetSeconds: 30 } };
		const initial = mode.transform(first, fixed, persistent, start, start);
		expect(times(initial).at(-1)).toBe("2026-12-10T04:00:30.000Z");
		const late = mode.transform(extended, fixed, persistent, start, start + hour);
		expect(times(late)).toEqual([...times(initial), "2026-12-10T05:00:00.000Z"]);
		const next = mode.transform(extended, fixed, persistent, start + hour, start + hour);
		expect(times(next).at(-1)).toBe("2026-12-10T05:00:30.000Z");
	});

	it("never extends the runtime deadline or grants a subagent an independent time budget", () => {
		const root = new PersistentThinking({ root: true, deadline: start + 5_000 });
		const child = new PersistentThinking({ root: false });
		expect(times(root.transform(first, model, persistent, start, start))).toEqual([
			"2026-12-10T04:00:00.000Z",
			"2026-12-10T04:00:05.000Z",
		]);
		expect(times(child.transform(first, model, persistent, start, start))).toEqual(["2026-12-10T04:00:00.000Z"]);
	});

	it("retires an active mode once and does not leak clocks into unsupported models or a new session", () => {
		const mode = new PersistentThinking({ root: true });
		const ordinary = { ...persistent, reasoning: Effort.Max };
		expect(mode.transform(first, model, ordinary, start, start)).toBe(first);
		expect(mode.transform(first, model, { ...persistent, forceReasoningOff: true }, start, start)).toBe(first);
		const initial = mode.transform(first, model, persistent, start, start);
		const off = mode.transform(extended, model, ordinary, start, start + hour);
		expect(off.messages.map(message => message.role)).toEqual(["user", "developer", "user", "developer"]);
		expect(off.messages[1]).toMatchObject({ persistentControl: true });
		expect(off.messages[3]).toMatchObject({ persistentControl: true });
		expect(times(off)).toEqual(times(initial));
		expect(mode.transform(extended, model, ordinary, start, start + 2 * hour)).toEqual(off);
		expect(mode.transform(first, model, { ...ordinary, sessionId: "other" }, start, start)).toBe(first);
		const unsupported = getBundledModel("openai-codex", "gpt-6.2-astra");
		expect(mode.transform(first, unsupported, persistent, start, start)).toBe(first);
	});

	it("resends the sent controls when the conversation continues as a fork, a cut fork, or a clone", () => {
		const mode = new PersistentThinking({ root: true });
		mode.transform(first, model, persistent, start, start);
		const sent = mode.transform(extended, model, persistent, start, start + hour);
		const followUp: Context = { messages: [...extended.messages, user(start + 2 * hour)] };
		const prefix = (context: Context) => context.messages.slice(0, sent.messages.length);

		// A fork continues the transcript under a new provider session id.
		const forked = new PersistentThinking({ root: true });
		forked.inherit(mode, "root");
		forked.rekey("root", "fork");
		expect(
			prefix(forked.transform(followUp, model, { ...persistent, sessionId: "fork" }, start, start + 2 * hour)),
		).toEqual(sent.messages);

		// A clone (`/tan`) starts from the source's controls under its own id.
		const clone = new PersistentThinking({ root: true });
		clone.inherit(mode, "clone");
		expect(
			prefix(clone.transform(followUp, model, { ...persistent, sessionId: "clone" }, start, start + 2 * hour)),
		).toEqual(sent.messages);

		// A side request after a branch switch, before the next main turn, replays the still-anchored controls.
		const switched: Context = { messages: [first.messages[0]!, user(start + 7_000), user(start + 8_000)] };
		const side = mode.replaySideTurn(switched, 2, model, "root");
		expect(side.messages.slice(0, 2)).toEqual([first.messages[0]!, sent.messages[1]!]);
		expect(side.messages.at(-2)).toMatchObject({
			persistentControl: true,
			content: expect.stringContaining("Persistent mode is disabled"),
		});

		// A cut fork keeps the controls its remaining history still anchors.
		const cut = new PersistentThinking({ root: true });
		cut.inherit(mode, "root");
		const rewritten: Context = { messages: [first.messages[0]!, user(start + 5_000)] };
		const afterCut = cut.transform(rewritten, model, persistent, start, start + 3 * hour);
		const firstControl = sent.messages[1]!;
		expect(afterCut.messages.slice(0, 2)).toEqual([first.messages[0]!, firstControl]);
	});
});

import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import { Agent, type StreamFn } from "@oh-my-pi/pi-agent-core";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import type { Api, AssistantMessage, Context, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { isPerCallContextMessage, markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	createSessionDateCwdReminderJournal,
	DateCwdReminderInjector,
	type DateCwdReminderJournal,
	type DateCwdReminderPlacement,
	isDateCwdReminderControl,
	renderDateCwdReminder,
} from "@oh-my-pi/pi-coding-agent/session/date-cwd-reminder";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { formatLocalCalendarDate } from "@oh-my-pi/pi-coding-agent/utils/local-date";
import { normalizePromptPath } from "@oh-my-pi/pi-coding-agent/utils/prompt-path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { collected as becomesCollectible } from "./helpers/gc";
import { createAssistantMessage, createAssistantMessage as ai } from "./helpers/agent-session-setup";

const D14 = "2026-08-14";
const D15 = "2026-08-15";
const D16 = "2026-08-16";
const D17 = "2026-08-17";

/** User-turn content carrying the reminder as a prefix. */
const prefixed = (date: string, text: string, cwd = "/work") => `${renderDateCwdReminder(date, cwd)}\n\n${text}`;
/** Wire form of a standalone developer reminder turn. */
const control = (date: string, cwd = "/work") => JSON.stringify(["developer", renderDateCwdReminder(date, cwd)]);
const wire = (messages: Message[]) => messages.map(message => JSON.stringify([message.role, message.content]));
const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
const toolResult = (text: string, timestamp: number, toolCallId = "call-1"): Message => ({
	role: "toolResult",
	toolCallId,
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp,
});
const send = (injector: DateCwdReminderInjector, messages: Message[], date: string, systemPrompt = ["system"]) =>
	injector.transform({ systemPrompt, messages }, date, "/work");
const datesIn = (messages: Message[]) =>
	messages.flatMap(message => JSON.stringify(message.content).match(/2026-08-1\d/) ?? []);

/** Every request resends the bytes of the one before it as its prefix. */
function expectAppendOnly(requests: string[][]): void {
	for (let request = 1; request < requests.length; request++) {
		expect(requests[request]!.slice(0, requests[request - 1]!.length)).toEqual(requests[request - 1]!);
	}
}

describe("DateCwdReminderInjector", () => {
	it("injects the first reminder without mutating the context", () => {
		const systemPrompt = ["PROJECT\n<critical>\n- Must act.\n</critical>"];
		const messages: Message[] = [user("hello", 1), ai("hi")];
		const context: Context = { systemPrompt, messages };

		const out = new DateCwdReminderInjector().transform(context, D14, "/work/omp");

		expect(out).not.toBe(context);
		expect(out.systemPrompt).toBe(systemPrompt);
		expect(out.messages).not.toBe(messages);
		expect(out.messages[0]).toEqual(user(prefixed(D14, "hello", "/work/omp"), 1));
		expect(out.messages[1]).toBe(messages[1]);
		expect(context.messages).toBe(messages);
	});

	it("prepends a text part before image parts", () => {
		const image = { type: "image" as const, data: "img", mimeType: "image/png" };
		const out = send(new DateCwdReminderInjector(), [{ role: "user", content: [image], timestamp: 1 }], D14);
		expect(out.messages[0]?.content).toEqual([{ type: "text", text: renderDateCwdReminder(D14, "/work") }, image]);
	});

	it("leaves contexts without a system prompt or user message untouched", () => {
		const injector = new DateCwdReminderInjector();
		const noSystem: Context = { systemPrompt: [], messages: [user("hi", 1)] };
		const noUser: Context = { systemPrompt: ["system"], messages: [ai("hi")] };
		expect(injector.transform(noSystem, D14, "/cwd")).toBe(noSystem);
		expect(injector.transform(noUser, D14, "/cwd")).toBe(noUser);
	});

	it("keeps prior reminder bytes, moves a changed reminder to the next user turn, and reuses objects on replay", () => {
		const injector = new DateCwdReminderInjector();
		const firstUser = user("first", 1);
		const first = injector.transform({ systemPrompt: ["system"], messages: [firstUser] }, D14, "/old");
		const replay = injector.transform({ systemPrompt: ["system"], messages: [firstUser] }, D14, "/old");
		expect(replay.messages[0]).toBe(first.messages[0]);

		const secondUser = user("second", 2);
		const second = injector.transform(
			{ systemPrompt: ["system"], messages: [firstUser, ai("done"), secondUser] },
			D15,
			"/new",
		);
		expect(second.messages[0]).toBe(first.messages[0]);
		expect(second.messages[2]?.content).toBe(prefixed(D15, "second", "/new"));
		expect(firstUser.content).toBe("first");
		expect(secondUser.content).toBe("second");
	});

	it("admits the replay memo on the second identical preparation, not the first", () => {
		const injector = new DateCwdReminderInjector();
		const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
		const context: Context = { systemPrompt: ["system"], messages: [firstUser] };

		// The first preparation is a miss: it builds the wire once and hands
		// back the array it allocated, snapshotting nothing.
		const first = injector.transform(context, "2026-08-14", "/work/omp");
		// The identical repeat is what admits the layout, so every later
		// preparation reuses it instead of re-running the per-message work.
		const second = injector.transform(context, "2026-08-14", "/work/omp");
		const third = injector.transform(context, "2026-08-14", "/work/omp");

		// Nothing is re-injected: the injected turn is the same object on
		// every preparation...
		expect(second.messages[0]).toBe(first.messages[0]);
		expect(third.messages[0]).toBe(first.messages[0]);
		// ...while each request still gets an array of its own.
		expect(second.messages).not.toBe(first.messages);
		expect(third.messages).not.toBe(second.messages);
		expect(third.messages).not.toBe(context.messages);
	});

	it("drops the admitted memo when an ordinary turn grows past it instead of pinning it", async () => {
		// Contract: once an ordinary turn appends messages, the admitted memo
		// can never hit again, so the miss must release both O(n) arrays —
		// not keep the old transcript reachable until an identical rebuild
		// happens along. The sentinel below sits mid-transcript and is never
		// injected, so only the memo's `refs` (and the O(1) boundary
		// signature's endpoints, which it is not) pins it; after the growing
		// turn plus a full GC it must be collectable.
		function buildAdmittedSentinel(): {
			ref: WeakRef<Message>;
			injector: DateCwdReminderInjector;
			messages: () => Message[];
		} {
			const injector = new DateCwdReminderInjector();
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const sentinel: Message = { role: "user", content: "sentinel-mid", timestamp: 2 };
			const last: Message = { role: "user", content: "last", timestamp: 3 };
			const context: Context = { systemPrompt: ["system"], messages: [first, sentinel, last] };
			injector.transform(context, "2026-08-14", "/work/omp");
			injector.transform({ ...context, messages: [...context.messages] }, "2026-08-14", "/work/omp");
			return {
				ref: new WeakRef(sentinel),
				injector,
				// The growing turn keeps the endpoints (the builder's closure
				// holds them) and hands the sentinel to no one: only the memo
				// could still reach it.
				messages: () => [first, last, { role: "user", content: "appended", timestamp: 4 }],
			};
		}
		const { ref, injector, messages } = buildAdmittedSentinel();
		// The next ordinary turn grows the transcript: the memo misses, and
		// the miss must clear it rather than leave it pinning the old arrays.
		const grown = injector.transform(
			{ systemPrompt: ["system"], messages: messages() },
			"2026-08-14",
			"/work/omp",
		);
		expect(grown.messages).toHaveLength(3);
		// Drop the frame's strong hold on the grown wire (its injected root
		// is a fresh object, but the endpoints ride it) so only the memo —
		// were it still admitted — could keep the sentinel alive.
		grown.messages.length = 0;
		expect(await becomesCollectible(ref, 2_000)).toBe(true);
		// Liveness anchor: the injector must stay alive across the probe
		// (otherwise the sentinel frees vacuously with its owner), so it is
		// used again here — and it must still serve fresh transforms after.
		const freshUser: Message = { role: "user", content: "fresh", timestamp: 5 };
		const post = injector.transform(
			{ systemPrompt: ["system"], messages: [freshUser] },
			"2026-08-14",
			"/work/omp",
		);
		expect(post.messages[0]).not.toBe(freshUser);
	});

	it("stops admitting a memo from a wire whose interior is rebuilt on every preparation", async () => {
		// Contract: a provider transform that recreates the interior tool
		// results (snapcompact.toolResults on a vision model) rebuilds the
		// wire on every preparation while the first and last messages keep
		// their identity. The boundary signature cannot see that, so the
		// memo admitted from such a wire is never replayed: the admission
		// only pays the two O(n) copies it costs, on exactly the long
		// transcript path this injector exists to keep clean. The injector
		// must notice the rebuilt interior and stop admitting from it.
		const injector = new DateCwdReminderInjector();
		const root: Message = { role: "user", content: "root", timestamp: 1 };
		const last: Message = { role: "user", content: "last", timestamp: 3 };
		// The interior is a fresh object on every preparation; the boundary
		// messages are the same objects throughout.
		const prepare = (): { ref: WeakRef<Message>; messages: Message[] } => {
			const interior: Message = {
				role: "toolResult",
				toolCallId: "call-rebuilt",
				toolName: "test_tool",
				content: [{ type: "text", text: "rebuilt" }],
				isError: false,
				timestamp: 2,
			};
			return { ref: new WeakRef(interior), messages: [root, interior, last] };
		};
		const build = (wire: Message[]): void => {
			injector.transform({ systemPrompt: ["system"], messages: wire }, "2026-08-14", "/work/omp");
		};
		// The first preparation records the boundary signature, the second
		// admits the memo, the third finds the interior rebuilt.
		build(prepare().messages);
		build(prepare().messages);
		build(prepare().messages);
		// The fourth preparation must not admit again: the memo it would
		// admit is never replayable, so it would only pay its copies.
		const fourth = prepare();
		const out = injector.transform(
			{ systemPrompt: ["system"], messages: fourth.messages },
			"2026-08-14",
			"/work/omp",
		);
		// Drop the frame's strong holds (the wire and the built output) so
		// only an admitted memo could keep the interior alive.
		fourth.messages.length = 0;
		out.messages.length = 0;
		expect(await becomesCollectible(fourth.ref, 2_000)).toBe(true);
		// Liveness anchor: the injector must stay alive across the probe
		// (otherwise the interior frees vacuously with its owner), so it is
		// used again here — and it must still serve fresh transforms after.
		const freshUser: Message = { role: "user", content: "fresh", timestamp: 4 };
		const post = injector.transform(
			{ systemPrompt: ["system"], messages: [freshUser] },
			"2026-08-14",
			"/work/omp",
		);
		expect(post.messages[0]).not.toBe(freshUser);
	});

	it("releases the admitted memo when the agent commits the turn", async () => {
		// Contract: a retry prepares the same request twice and admits the
		// memo, then the turn commits through `Agent.appendMessage()` —
		// which grows the history without replacing it. The memo can never
		// be replayed after that, and it pins the whole provider wire, so
		// the agent must release it when the transcript grows instead of
		// holding it until the next request.
		const injector = new DateCwdReminderInjector();
		const agent = new Agent({ onHistoryChanged: () => injector.release() });
		// The wire holds one turn that is never injected, so only the memo
		// can keep it reachable.
		const buildWire = (): { ref: WeakRef<Message>; messages: Message[] } => {
			const root: Message = { role: "user", content: "root", timestamp: 1 };
			const interior: Message = {
				role: "toolResult",
				toolCallId: "call-interior",
				toolName: "test_tool",
				content: [{ type: "text", text: "interior" }],
				isError: false,
				timestamp: 2,
			};
			return { ref: new WeakRef(interior), messages: [root, interior] };
		};
		const wire = buildWire();
		// Two identical preparations admit the memo over this wire.
		injector.transform({ systemPrompt: ["system"], messages: wire.messages }, "2026-08-14", "/work/omp");
		injector.transform({ systemPrompt: ["system"], messages: [...wire.messages] }, "2026-08-14", "/work/omp");
		// The turn commits: the assistant message is appended to the
		// transcript, which grows the history the memo was pinned to.
		agent.appendMessage(createAssistantMessage("ok"));
		// The memo is released, so nothing pins the wire any more.
		wire.messages.length = 0;
		expect(await becomesCollectible(wire.ref, 2_000)).toBe(true);
		// Liveness anchor: the injector must stay alive across the probe.
		const freshUser: Message = { role: "user", content: "fresh", timestamp: 4 };
		const post = injector.transform(
			{ systemPrompt: ["system"], messages: [freshUser] },
			"2026-08-14",
			"/work/omp",
		);
		expect(post.messages[0]).not.toBe(freshUser);
	});

	it("does not pin a provider-normalized boundary message after the turn commits", async () => {
		// Contract: the O(1) admission signature records the boundary messages
		// of the wire it was handed, and that wire is not the transcript — a
		// provider transform clones a normalized image/tool turn. Once the
		// one-shot turn commits, the session transcript holds the
		// pre-normalization turn and the prepared context is dropped, so that
		// boundary is reachable only through the injector, where it can never
		// match again (the transcript has grown). A strong signature keeps the
		// clone — and every message it transitively owns — alive until the next
		// request or the session is disposed; for a one-shot session that never
		// sends again, that is the rest of the process.
		function prepareCommittedTurn(): { ref: WeakRef<Message>; injector: DateCwdReminderInjector } {
			const injector = new DateCwdReminderInjector();
			const root: Message = { role: "user", content: "root", timestamp: 1 };
			// The wire's last turn is the provider's normalized copy of the sent
			// one, so the session transcript never holds this object.
			const normalized: Message = { role: "user", content: "normalized-image", timestamp: 2 };
			const context: Context = { systemPrompt: ["system"], messages: [root, normalized] };
			// One preparation for the turn: only the O(1) boundary signature is
			// recorded, no memo is admitted, so nothing else holds the
			// normalized turn back.
			injector.transform(context, "2026-08-14", "/work/omp");
			return { ref: new WeakRef(normalized), injector };
		}
		const { ref, injector } = prepareCommittedTurn();
		expect(await becomesCollectible(ref, 2_000)).toBe(true);
		// Liveness anchor: the injector must survive the probe above, or the
		// boundary frees vacuously with its owner. It must also keep injecting
		// on the next turn.
		const freshUser: Message = { role: "user", content: "fresh", timestamp: 3 };
		const post = injector.transform(
			{ systemPrompt: ["system"], messages: [freshUser] },
			"2026-08-14",
			"/work/omp",
		);
		expect(post.messages[0]).not.toBe(freshUser);
	});

	it("rebuilds the wire when the caller edits the input array in place", () => {
		const injector = new DateCwdReminderInjector();
		const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
		const secondUser: Message = { role: "user", content: "second", timestamp: 2 };
		const context: Context = { systemPrompt: ["system"], messages: [firstUser, secondUser] };

		const first = injector.transform(context, "2026-08-14", "/work/omp");
		expect(first.messages).toHaveLength(2);
		expect(first.messages[0]).not.toBe(firstUser);
		expect(first.messages[1]).toBe(secondUser);

		// A second identical transform admits the replay memo (two-hit
		// admission: the first only records the O(1) boundary signature),
		// so the in-place edit below must defeat the memo's
		// element-identity check — not merely miss an unadmitted one.
		const admitted = injector.transform(
			{ ...context, messages: [...context.messages] },
			"2026-08-14",
			"/work/omp",
		);
		expect(admitted.messages[0]).toBe(first.messages[0]);

		// The caller replaces an element of its own input array in place: the
		// memo's element-identity check must miss and rebuild, or the replay
		// serves the stale layout with the replaced turn still on the wire.
		const replacement: Message = { role: "user", content: "replaced", timestamp: 3 };
		context.messages[1] = replacement;

		const replay = injector.transform(context, "2026-08-14", "/work/omp");

		expect(replay.messages).toHaveLength(2);
		expect(replay.messages[0]).toBe(first.messages[0]);
		expect(replay.messages[1]).toBe(replacement);
		expect(replay.messages).not.toContain(secondUser);
	});

	it("hands each request its own array so a retained context is never rewritten", () => {
		const injector = new DateCwdReminderInjector();
		const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
		const context: Context = { systemPrompt: ["system"], messages: [firstUser] };

		// A provider like `streamMock` records the `Context` it is handed per call, so
		// array identity is part of what it observed.
		const first = injector.transform({ ...context }, "2026-08-14", "/work/omp");
		const replay = injector.transform({ ...context }, "2026-08-14", "/work/omp");
		expect(replay.messages).not.toBe(first.messages);
		expect(replay.messages[0]).toBe(first.messages[0]);

		// A second custom provider appends its own marker to the array it was handed.
		const marker: Message = { role: "developer", content: "provider-only", timestamp: 2 };
		replay.messages.push(marker);
		expect(first.messages).toHaveLength(1);
		expect(first.messages).not.toContain(marker);

		// A late mutation by the first provider must not reach a later request either.
		first.messages.push({ role: "developer", content: "late", timestamp: 3 });
		const third = injector.transform({ ...context }, "2026-08-14", "/work/omp");
		expect(third.messages).toHaveLength(1);
		expect(third.messages).not.toBe(first.messages);
		expect(third.messages[0]).toBe(first.messages[0]);
	});

	it("serves the memo's own layout after a consumer reorders the array it was handed", () => {
		const injector = new DateCwdReminderInjector();
		const firstUser: Message = { role: "user", content: "first", timestamp: 1 };
		const anchor = createAssistantMessage("tool turn");
		const messageSet = () => [firstUser, anchor];

		injector.transform({ systemPrompt: ["system"], messages: messageSet() }, "2026-08-14", "/old");
		// The cwd moves mid tool loop: the continuation carries the reminder as
		// a developer control on the tail.
		injector.transform({ systemPrompt: ["system"], messages: messageSet() }, "2026-08-15", "/new");
		// An identical repeat is what admits the memo the reorder below must
		// survive: the first `/new` build only records the O(1) boundary
		// signature, so `live` would otherwise own its array outright.
		const live = injector.transform({ systemPrompt: ["system"], messages: messageSet() }, "2026-08-15", "/new");
		const control = live.messages.at(-1)!;
		expect(control.role).toBe("developer");
		expect(isDateCwdReminderControl(control)).toBe(true);

		// A downstream consumer reorders the tail it was handed: a copy of the
		// turn the control was appended after lands behind it.
		live.messages.push(anchor);
		expect(live.messages.at(-1)).toBe(anchor);

		// A third identical build serves the admitted memo, so it must hand out
		// a copy of the memo's own array. Admitting by returning that array
		// instead of a copy would let the splice above rewrite what every later
		// request is sent.
		const replay = injector.transform({ systemPrompt: ["system"], messages: messageSet() }, "2026-08-15", "/new");

		// The reordered array is not replayed: the reminder control stays where
		// it was appended, after the occurrence it belongs to.
		expect(replay.messages).not.toBe(live.messages);
		expect(replay.messages).toHaveLength(3);
		expect(replay.messages[2]).toBe(control);
	});

	it("frees the discarded transcript on release instead of pinning it in the memo", async () => {
		// Contract: once the owner reports a wholesale history replacement, the
		// injector must hold no reference — memo or otherwise — that keeps a
		// discarded turn alive. The sentinel tail below is never injected, so
		// only the admitted replay memo pins it; after `release()` plus a full
		// GC it must be collectable. Collection runs from a fresh timer
		// callback per the shared `becomesCollectible` probe: JSC scans stale
		// async frames conservatively, so `Bun.gc(true)` issued from this
		// resumed async frame can retain the released tail; a timer callback
		// runs on the event loop's shallow stack, out of reach of those
		// frames. The 2s deadline sits far inside Bun's 5s per-test default,
		// leaving timeout margin.
		function buildPinnedTail(): { ref: WeakRef<Message>; injector: DateCwdReminderInjector } {
			const injector = new DateCwdReminderInjector();
			const tail: Message = { role: "user", content: "sentinel-tail", timestamp: 2 };
			const first: Message = { role: "user", content: "first", timestamp: 1 };
			const context: Context = { systemPrompt: ["system"], messages: [first, tail] };
			// Two-hit admission: the first transform only records the O(1)
			// boundary signature into #pending, so the sentinel must be built
			// twice to land in the admitted memo this test names.
			injector.transform(context, "2026-08-14", "/work/omp");
			injector.transform({ ...context, messages: [...context.messages] }, "2026-08-14", "/work/omp");
			return { ref: new WeakRef(tail), injector };
		}
		const { ref, injector } = buildPinnedTail();
		injector.release();
		expect(await becomesCollectible(ref, 2_000)).toBe(true);
		// Liveness anchor: the injector must stay alive across the loop above
		// (otherwise the tail frees vacuously with its owner), so it is used
		// again here — and it must still serve fresh transforms afterwards.
		const freshUser: Message = { role: "user", content: "fresh", timestamp: 3 };
		const post = injector.transform(
			{ systemPrompt: ["system"], messages: [freshUser] },
			"2026-08-14",
			"/work/omp",
		);
		expect(post.messages[0]).not.toBe(freshUser);
	});

	it("keeps the reminders of turns a compaction retains when the first user turn changes", () => {
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const kept = user("kept", 2);
		const toolTurn = ai("calling a tool");
		// The cwd moves mid tool loop: the continuation carries the reminder as a control.
		const history = [first, ai("a"), kept, toolTurn];
		injector.transform({ systemPrompt: ["system"], messages: [first] }, D14, "/old");
		injector.transform({ systemPrompt: ["system"], messages: history }, D14, "/old");
		const live = injector.transform({ systemPrompt: ["system"], messages: history }, D14, "/new");
		const ctrl = live.messages.at(-1)!;
		expect(ctrl.role).toBe("developer");

		// A compaction replaces everything before `kept` with a new summary turn.
		const after = injector.transform(
			{ systemPrompt: ["system"], messages: [user("summary", 3), kept, toolTurn] },
			D14,
			"/new",
		);
		expect(after.messages.slice(1)).toEqual([kept, toolTurn, ctrl]);
		expect(after.messages[0]?.content).toBe(prefixed(D14, "summary", "/new"));
	});

	it("appends a changed reminder when each request carries new copies of the earlier turns", () => {
		// Context hooks and secret obfuscation hand over equal but newly allocated messages per request.
		const injector = new DateCwdReminderInjector();
		const firstUser = user("first", 1);
		const first = send(injector, [firstUser], D14);
		const second = send(injector, [structuredClone(firstUser), ai("done"), user("second", 2)], D15);
		expect(second.messages[0]?.content).toBe(first.messages[0]!.content);
		expect(second.messages[2]?.content).toBe(prefixed(D15, "second"));
	});

	it("keeps a mid-loop reminder behind its anchor when the turns are copied again", () => {
		const injector = new DateCwdReminderInjector();
		const history: Message[] = [user("first", 1), ai("call 1"), toolResult("call-1", 2)];
		send(injector, [history[0]!], D14);
		// The date rolls over between tool continuations: no new user turn exists, so a control follows the tail.
		const rolled = send(injector, structuredClone(history), D15);
		const next = send(injector, structuredClone([...history, ai("call 2"), toolResult("call-2", 3, "call-2")]), D15);
		expect(wire(next.messages).slice(0, rolled.messages.length)).toEqual(wire(rolled.messages));
		expect(wire(rolled.messages).at(-1)).toBe(control(D15));
		expect(next.messages).toHaveLength(rolled.messages.length + 2);
	});

	it("gives the newest of two identical same-millisecond turns the changed reminder", () => {
		// Programmatic steering can append a byte-identical user turn within the same millisecond.
		const injector = new DateCwdReminderInjector();
		const ok = user("ok", 1);
		const assistant = ai("a");
		send(injector, [ok], D14);
		const rolled = send(injector, structuredClone([ok, assistant, ok]), D15);
		expect(rolled.messages.map(message => message.content)).toEqual([
			prefixed(D14, "ok"),
			assistant.content,
			prefixed(D15, "ok"),
		]);
	});

	it.each([false, true])(
		"keeps a turn's reminder when its content is rewritten in place (later turn: %s)",
		laterTurn => {
			// Secret obfuscation re-renders an earlier turn once it learns a new secret.
			const injector = new DateCwdReminderInjector();
			const first = user(laterTurn ? "first" : "token abc", 1);
			const second = user(laterTurn ? "token abc" : "second", 2);
			send(injector, [first], D14);
			if (laterTurn) send(injector, [first, ai("a"), second], D15);
			const redact = (message: Message) => user("token [redacted]", message.timestamp);
			const out = send(
				injector,
				laterTurn ? [first, ai("a"), redact(second)] : [redact(first), ai("a"), second],
				D15,
			);
			expect(out.messages.map(message => message.content)).toEqual([
				prefixed(D14, laterTurn ? "first" : "token [redacted]"),
				expect.anything(),
				prefixed(D15, laterTurn ? "token [redacted]" : "second"),
			]);
		},
	);

	it("keeps a mid-loop reminder when its anchoring tool result is re-rendered", () => {
		// Image clamps and inline-snapshot transforms rewrite a tool result between requests.
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		send(injector, [first], D14);
		const rolled = send(injector, [first, ai("call"), toolResult("FULL OUTPUT", 2)], D15);
		const next = send(injector, [first, ai("call"), toolResult("TRUNCATED", 2), ai("call 2")], D15);
		expect(wire(rolled.messages).at(-1)).toBe(control(D15));
		expect(wire([next.messages[3]!])[0]).toBe(control(D15));
		expect(isDateCwdReminderControl(next.messages[3]!)).toBe(true);
	});

	it("keeps a retained turn's reminder when a compaction drops an identical same-millisecond turn", () => {
		const injector = new DateCwdReminderInjector();
		const ok = user("ok", 1);
		send(injector, [ok], D14);
		const rolled = send(injector, structuredClone([ok, ai("a"), ok]), D15);
		const after = send(injector, [user("summary", 3), structuredClone(ok)], D15);
		expect(after.messages[1]?.content).toBe(rolled.messages[2]!.content);
		expect(after.messages[0]?.content).toBe(prefixed(D15, "summary"));
	});

	it("drops a mid-loop reminder when a compaction drops the turn it was anchored to", () => {
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const second = ai("b");
		send(injector, [first], D14);
		const rolled = send(injector, [first, ai("a"), toolResult("one", 2)], D15);
		expect(rolled.messages.at(-1)?.role).toBe("developer");
		send(injector, [first, ai("a"), toolResult("one", 2), second, toolResult("two", 2)], D15);
		// The second result never had the reminder behind it; it must not inherit it from the dropped one.
		const after = send(injector, [user("summary", 3), second, toolResult("two", 2)], D15);
		expect(after.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
	});

	it("keeps a turn's reminder when a later same-millisecond turn is not resent", () => {
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const steer = user("go", 5);
		send(injector, [first], D14);
		const rolled = send(injector, [first, ai("a"), steer], D15);
		send(injector, [first, ai("a"), steer, ai("b"), structuredClone(steer)], D15);
		// The last turn is aborted and never resent; the earlier one keeps its bytes.
		const after = send(injector, [first, ai("a"), steer], D15);
		expect(after.messages[2]?.content).toBe(rolled.messages[2]!.content);
		expect(after.messages[2]?.content).toBe(prefixed(D15, "go"));
	});

	it("keeps the main conversation's bytes when another conversation's request runs between two of its own", () => {
		// A side request (the advisor) sends a history of its own through the main loop's transform.
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const main = send(injector, [first], D14);
		const advisor = send(injector, [user("review the turn", 10)], D15, ["advisor"]);
		const after = send(injector, [first, ai("a"), user("second", 20)], D15);
		expect(advisor.messages[0]?.content).toBe(prefixed(D15, "review the turn"));
		expect(after.messages[0]?.content).toBe(main.messages[0]!.content);
		expect(after.messages[0]?.content).toBe(prefixed(D14, "first"));
		expect(after.messages[2]?.content).toBe(prefixed(D15, "second"));
	});

	it("keeps a compaction's retained turns when another conversation's request came in between", () => {
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const kept = user("kept", 2);
		send(injector, [first], D14);
		const rolled = send(injector, [first, ai("a"), kept], D15);
		send(injector, [user("review", 10)], D15, ["advisor"]);
		const after = send(injector, [user("summary", 20), kept, ai("b")], D15);
		expect(after.messages[1]?.content).toBe(rolled.messages[2]!.content);
		expect(after.messages[1]?.content).toBe(prefixed(D15, "kept"));
	});

	// A context hook (superpowers' bootstrap) inserts its own first message, built afresh and
	// stamped `Date.now()`, on every request until the run ends.
	it.each([
		{ advisorRequests: "none", label: "" },
		// The side request's state sits between the main conversation's.
		{ advisorRequests: "every", label: " with a side request before each request" },
		// The side request's state ages behind more main requests than the injector keeps conversations for.
		{ advisorRequests: "once", label: " with one side request ten requests back" },
	])("keeps a first turn a context hook re-creates under a new timestamp$label", ({ advisorRequests }) => {
		const injector = new DateCwdReminderInjector();
		let stamp = 1000;
		const advisorTurn = user("review the turn", 2);
		const history: Message[] = [user("task", 1)];
		const main = (date: string) => wire(send(injector, [user("BOOTSTRAP", stamp++), ...history], date).messages);
		const advisor = (date: string) => send(injector, [advisorTurn], date, ["advisor"]);
		const sent: string[][] = [];
		let firstAdvisor: Context | undefined;
		for (let request = 0; request < 10; request++) {
			if (advisorRequests === "every" || (advisorRequests === "once" && request === 0)) {
				firstAdvisor ??= advisor(D14);
			}
			sent.push(main(D14));
			history.push(ai(`call ${request}`), toolResult(`result ${request}`, 10 + request, `call-${request}`));
		}
		const rolledAdvisor = advisorRequests === "none" ? undefined : advisor(D15);
		sent.push(main(D15));
		history.push(ai("call last"));
		sent.push(main(D15));

		expectAppendOnly(sent);
		expect(sent[0]![0]).toBe(JSON.stringify(["user", prefixed(D14, "BOOTSTRAP")]));
		expect(sent.at(-2)!.at(-1)).toBe(control(D15));
		expect(sent.at(-1)!.filter(message => message === control(D15))).toHaveLength(1);
		if (rolledAdvisor) expect(rolledAdvisor.messages[0]?.content).toBe(firstAdvisor!.messages[0]!.content);
	});

	it.each([false, true])(
		"tells the model the new date again when a request leaves out the turn that carried it (re-created first turn: %s)",
		recreated => {
			// A side request (/btw) appends its own question; the question takes the new date,
			// and the next main request does not resend it.
			const injector = new DateCwdReminderInjector();
			let stamp = 1000;
			const head = (): Message[] => (recreated ? [user("BOOTSTRAP", stamp++)] : []);
			const loop = [user("task", 1), ai("call 1"), toolResult("result", 3)];
			send(injector, [...head(), loop[0]!], D14);
			const side = send(injector, [...head(), ...loop, user("side question", 50)], D15);
			const main = send(injector, [...head(), ...loop], D15);
			expect(side.messages.at(-1)?.content).toBe(prefixed(D15, "side question"));
			expect(wire(main.messages).at(-1)).toBe(control(D15));
		},
	);

	it("leaves a re-created turn after a compaction summary unchanged when the date rolls over", () => {
		// The hook inserts its bootstrap behind the summary, so it is not the first user turn.
		const injector = new DateCwdReminderInjector();
		const summary = user("summary", 5);
		const prompt = user("next step", 6);
		const first = send(injector, [summary, user("BOOTSTRAP", 1000), prompt], D14);
		const rolled = send(
			injector,
			[summary, user("BOOTSTRAP", 1001), prompt, ai("call 1"), toolResult("result", 7)],
			D15,
		);
		expect(wire(rolled.messages).slice(0, first.messages.length)).toEqual(wire(first.messages));
		expect(rolled.messages[1]?.content).toBe("BOOTSTRAP");
		expect(wire(rolled.messages).at(-1)).toBe(control(D15));
	});

	it("tells the model the date again after a branch back to before the turn that carried it", () => {
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const assistant = ai("a");
		send(injector, [first], D14);
		const rolled = send(injector, [first, assistant, user("second", 20)], D15);
		// `/branch` back to before `second`: the new turn replaces it.
		const branched = send(injector, [first, assistant, user("instead", 30)], D15);
		expect(rolled.messages[2]?.content).toBe(prefixed(D15, "second"));
		expect(branched.messages[0]?.content).toBe(rolled.messages[0]!.content);
		expect(branched.messages[2]?.content).toBe(prefixed(D15, "instead"));
	});

	it("continues a compacted fork from its own state, not from the fork used last", () => {
		// Two forks share the turns before their branch point; each is compacted, and the user
		// returns to the first fork and compacts it again before its next request.
		const injector = new DateCwdReminderInjector();
		const first = user("first", 1);
		const shared = user("shared", 3);
		const forkTurn = user("fork turn", 5);
		const assistant = ai("a");
		const forkAssistant = ai("b");
		send(injector, [first, assistant, shared], D14);
		const rolled = send(injector, [first, assistant, shared, forkAssistant, forkTurn], D15);
		const compacted = (summary: string, timestamp: number, tail: Message[]) =>
			send(injector, [user(summary, timestamp), ...tail], D15);
		compacted("fork one summary", 10, [shared, forkAssistant, forkTurn]);
		compacted("fork two summary", 11, [shared, user("other fork", 7)]);
		const again = compacted("fork one summary again", 20, [shared, forkAssistant, forkTurn]);
		expect(rolled.messages[4]?.content).toBe(prefixed(D15, "fork turn"));
		expect(again.messages[3]?.content).toBe(rolled.messages[4]!.content);
	});

	describe("with a journal", () => {
		const createJournal = () => {
			const placements: DateCwdReminderPlacement[] = [];
			let loads = 0;
			const journal: DateCwdReminderJournal = {
				load: () => {
					loads++;
					return placements;
				},
				record: placement => {
					placements.push(placement);
				},
			};
			return { placements, journal, loads: () => loads };
		};
		/** A per-call status message a context hook rebuilds for every request with a fixed timestamp. */
		const status = (perCall: boolean): Message => {
			const message = user("STATUS", 0);
			if (perCall) markPerCallContextMessage(message);
			return message;
		};

		it("sends an earlier injector's turns with the reminders they were sent with", () => {
			const { journal } = createJournal();
			const loop = [user("first", 1), ai("calling a tool"), toolResult("notes", 3)];
			const earlier = new DateCwdReminderInjector(journal);
			send(earlier, [loop[0]!], D14);
			// The date rolls over mid tool loop: the continuation carries it as a developer turn.
			const sent = send(earlier, loop, D15);
			// A resumed session or a revived subagent: a new process, days later.
			const resumed = send(new DateCwdReminderInjector(journal), [...loop, ai("done"), user("next", 5)], D17);
			expect(wire(resumed.messages).slice(0, sent.messages.length)).toEqual(wire(sent.messages));
			expect(isDateCwdReminderControl(resumed.messages[3]!)).toBe(true);
			expect(resumed.messages.at(-1)?.content).toBe(prefixed(D17, "next"));
		});

		it("records each reminder it places once", () => {
			const { placements, journal } = createJournal();
			const injector = new DateCwdReminderInjector(journal);
			const first = user("first", 1);
			send(injector, [first], D14);
			send(injector, [first], D14);
			send(injector, [first, ai("a"), user("second", 3)], D15);
			expect(placements).toEqual([
				{
					conversation: "user:1:",
					turn: "user:1:",
					reminder: renderDateCwdReminder(D14, "/work"),
					placement: "prefix",
					firstTurn: expect.any(String),
				},
				{
					conversation: "user:1:",
					turn: "user:3:",
					reminder: renderDateCwdReminder(D15, "/work"),
					placement: "prefix",
				},
			]);
		});

		it("moves an earlier injector's control off a per-call message, so today's reminder stays last and is placed once", () => {
			const { placements, journal } = createJournal();
			const result = toolResult("notes", 3);
			const history = [user("task", 1), ai("calling a tool"), result];
			// An injector from before per-call messages were excluded anchored the day-two control on the status.
			const earlier = new DateCwdReminderInjector(journal);
			send(earlier, [...history, status(false)], D14);
			send(earlier, [...history, status(false)], D15);
			expect(placements.at(-1)).toMatchObject({ turn: "user:0:", placement: "control" });

			const resumed = new DateCwdReminderInjector(journal);
			const journalSizes: number[] = [];
			for (let request = 0; request < 3; request++) {
				expect(datesIn(send(resumed, [...history, status(true)], D16).messages)).toEqual([D14, D15, D16]);
				journalSizes.push(placements.length);
			}
			expect(new Set(journalSizes).size).toBe(1);

			// Reopen after the conversation grew: the journaled move keeps day two right after the turn it moved to.
			const later = [...history, ai("calling another tool"), toolResult("notes", 5, "call-2")];
			const sizeBeforeReopen = placements.length;
			const reopened = new DateCwdReminderInjector(journal);
			for (let request = 0; request < 2; request++) {
				const out = send(reopened, [...later, status(true)], D16);
				expect(datesIn(out.messages)).toEqual([D14, D15, D16]);
				const dayTwo = out.messages.findIndex(message => JSON.stringify(message.content).includes(D15));
				expect(out.messages[dayTwo - 1]).toBe(result);
			}
			expect(placements.length).toBe(sizeBeforeReopen);
		});

		it("keeps a moved control ahead of a newer control already at its new turn when the session reopens", () => {
			const { placements, journal } = createJournal();
			const history = [user("task", 1), ai("calling a tool"), toolResult("notes", 3)];
			const earlier = new DateCwdReminderInjector(journal);
			send(earlier, [...history, status(false)], D14);
			send(earlier, [...history, status(false)], D15);
			// ...and the day-three control already sits after the tool result.
			journal.record({
				conversation: "user:1:",
				turn: "toolResult:3",
				reminder: renderDateCwdReminder(D16, "/work"),
				placement: "control",
			});
			const datesOf = (withStatus = true) =>
				datesIn(
					send(new DateCwdReminderInjector(journal), withStatus ? [...history, status(true)] : history, D16)
						.messages,
				);
			// The resume moves day two after the tool result, ahead of day three, and journals the move.
			expect(datesOf()).toEqual([D14, D15, D16]);
			const sizeAfterMove = placements.length;
			// A reopen replays the journal: day two keeps its place, with or without the old anchor.
			expect(datesOf()).toEqual([D14, D15, D16]);
			expect(datesOf(false)).toEqual([D14, D15, D16]);
			expect(placements.length).toBe(sizeAfterMove);
		});

		it("dates the first turn today when the journal has no reminder for it", () => {
			const out = send(new DateCwdReminderInjector(createJournal().journal), [user("old", 1), ai("a")], D17);
			expect(out.messages[0]?.content).toBe(prefixed(D17, "old"));
		});

		it("keeps the date of a turn whose request was interrupted before any reply", () => {
			const { journal } = createJournal();
			const first = user("first", 1);
			const sent = send(new DateCwdReminderInjector(journal), [first], D14);
			const resumed = send(new DateCwdReminderInjector(journal), [first], D16);
			expect(wire(resumed.messages).slice(0, 1)).toEqual(wire(sent.messages));
			expect(wire(resumed.messages).at(-1)).toBe(control(D16));
		});

		it("sends a switched-in transcript's turns with the reminders that transcript recorded", () => {
			// Two forks of one session share their first turn; only the second fork sent `branch`.
			const placement = (turn: string, date: string): DateCwdReminderPlacement => ({
				conversation: "user:1:",
				turn,
				reminder: renderDateCwdReminder(date, "/work"),
				placement: "prefix",
			});
			const forks: Record<string, DateCwdReminderPlacement[]> = {
				one: [],
				two: [placement("user:1:", D14), placement("user:7:", D15)],
			};
			let current = "one";
			const journal: DateCwdReminderJournal = {
				load: () => forks[current]!,
				record: entry => {
					forks[current]!.push(entry);
				},
				scope: () => current,
			};
			const injector = new DateCwdReminderInjector(journal);
			const first = user("first", 1);
			send(injector, [first], D14);
			current = "two";
			const switched = send(injector, [first, ai("a"), user("branch", 7), ai("b"), user("next", 9)], D16);
			expect(switched.messages[2]?.content).toBe(prefixed(D15, "branch"));
			expect(switched.messages[4]?.content).toBe(prefixed(D16, "next"));
		});

		it("sends a sibling branch's turns with their own reminders after a tree move", () => {
			using tempDir = TempDir.createSync("@pi-date-cwd-tree-");
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const first = user("first", 1);
			const reply = ai("a");
			const sideB = user("side b", 7);
			const replyB = ai("b");
			const sideA = user("side a", 8);
			const earlier = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
			sessionManager.appendMessage(first);
			send(earlier, [first], D14);
			const forkPoint = sessionManager.appendMessage(reply);
			sessionManager.appendMessage(sideB);
			const sentB = send(earlier, [first, reply, sideB], D15);
			const leafB = sessionManager.appendMessage(replyB);
			sessionManager.branch(forkPoint);
			sessionManager.appendMessage(sideA);

			// Reopened later: the new process serves branch A, then the tree moves to branch B.
			const resumed = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
			send(resumed, [first, reply, sideA], D16);
			sessionManager.branch(leafB);
			const next = user("next", 9);
			sessionManager.appendMessage(next);
			const moved = send(resumed, [first, reply, sideB, replyB, next], D16);
			expect(wire(moved.messages).slice(0, 3)).toEqual(wire(sentB.messages));
			expect(moved.messages[4]?.content).toBe(prefixed(D16, "next"));
		});

		it("sends turns another process appended with that process's reminders after a reload", () => {
			using tempDir = TempDir.createSync("@pi-date-cwd-reload-");
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const [first, reply, second, secondReply, third] = [
				user("first", 1),
				ai("a"),
				user("second", 5),
				ai("b"),
				user("third", 9),
			];
			const here = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
			sessionManager.appendMessage(first);
			send(here, [first], D14);
			sessionManager.appendMessage(reply);
			// Another process continues the same session the next day; this one then reloads it.
			const elsewhere = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
			sessionManager.appendMessage(second);
			const sentElsewhere = send(elsewhere, [first, reply, second], D15);
			sessionManager.appendMessage(secondReply);
			sessionManager.appendMessage(third);
			const reloaded = send(here, [first, reply, second, secondReply, third], D15);
			expect(wire(reloaded.messages).slice(0, 3)).toEqual(wire(sentElsewhere.messages));
			expect(reloaded.messages[4]?.content).toBe("third");
		});

		it("starts the history after /clear afresh even when its first turn repeats an earlier one", () => {
			using tempDir = TempDir.createSync("@pi-date-cwd-clear-");
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const injector = new DateCwdReminderInjector(createSessionDateCwdReminderJournal(sessionManager));
			// A context hook's static bootstrap message opens both histories.
			const before = user("BOOTSTRAP", 1);
			sessionManager.appendMessage(before);
			send(injector, [before], D14);
			sessionManager.appendMessage(ai("a"));
			sessionManager.appendResetBoundary();
			const after = send(injector, [user("BOOTSTRAP", 50)], D16);
			expect(after.messages[0]?.content).toBe(prefixed(D16, "BOOTSTRAP"));
		});

		it("resends a retained turn with its own reminder after a compaction renumbered it", () => {
			const { journal } = createJournal();
			const earlier = new DateCwdReminderInjector(journal);
			const ok = user("ok", 1);
			const summary = user("summary", 3);
			send(earlier, [ok], D14);
			// Two same-millisecond turns: the second is `user:1:#1` and takes the new date.
			send(earlier, structuredClone([ok, ai("a"), ok]), D15);
			// The compaction drops the first, so the survivor is `user:1:` now.
			const compacted = send(earlier, [summary, structuredClone(ok)], D15);
			const resumed = send(
				new DateCwdReminderInjector(journal),
				[summary, structuredClone(ok), ai("b"), user("next", 5)],
				D16,
			);
			expect(wire(resumed.messages).slice(0, 2)).toEqual(wire(compacted.messages));
			expect(compacted.messages[1]?.content).toBe(prefixed(D15, "ok"));
		});

		it("leaves out a dropped turn's developer reminder after a compaction renumbered its twin", () => {
			const { journal } = createJournal();
			const earlier = new DateCwdReminderInjector(journal);
			const first = user("first", 1);
			const result = toolResult("same", 2);
			const call = ai("a");
			const summary = user("summary", 3);
			send(earlier, [first], D14);
			// The reminder follows the first of two identical results.
			send(earlier, structuredClone([first, call, result]), D15);
			send(earlier, structuredClone([first, call, result, call, result]), D15);
			// The compaction drops the first result; its twin now holds the key it had.
			const compacted = send(earlier, structuredClone([summary, call, result]), D15);
			const resumed = send(
				new DateCwdReminderInjector(journal),
				structuredClone([summary, call, result, ai("b")]),
				D15,
			);
			expect(compacted.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
			expect(wire(resumed.messages).slice(0, 3)).toEqual(wire(compacted.messages));
			expect(resumed.messages.map(message => message.role)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"assistant",
			]);
		});

		it("finds a first turn a context hook re-creates on every request, without reading the journal each time", () => {
			const { journal, loads } = createJournal();
			let stamp = 1000;
			const history: Message[] = [user("task", 1)];
			const sendHooked = (injector: DateCwdReminderInjector, date: string) =>
				send(injector, [user("BOOTSTRAP", stamp++), ...history], date);
			const earlier = new DateCwdReminderInjector(journal);
			let sent = sendHooked(earlier, D14);
			for (let request = 0; request < 5; request++) {
				history.push(ai(`call ${request}`));
				sent = sendHooked(earlier, D14);
			}
			expect(loads()).toBe(1);
			history.push(ai("done"), user("next", 50));
			const resumed = sendHooked(new DateCwdReminderInjector(journal), D16);
			expect(wire(resumed.messages).slice(0, sent.messages.length)).toEqual(wire(sent.messages));
			expect(resumed.messages.at(-1)?.content).toBe(prefixed(D16, "next"));
		});

		it.each([false, true])(
			"keeps the task's bytes when a leading per-call user turn is left out of a later request (revived: %s)",
			revived => {
				const { placements, journal } = createJournal();
				const task: Message = { role: "user", content: "task", attribution: "agent", timestamp: 1 };
				const leading = user("per-call context", 2);
				markPerCallContextMessage(leading);
				const earlier = new DateCwdReminderInjector(journal);
				const sent = send(earlier, [leading, task], D14);
				// An IRC wake: the next request starts with the task itself.
				const next = send(
					revived ? new DateCwdReminderInjector(journal) : earlier,
					[task, ai("calling a tool")],
					D14,
				);
				expect(wire(sent.messages)[1]).toBe(JSON.stringify(["user", prefixed(D14, "task")]));
				expect(wire(next.messages)[0]).toBe(wire(sent.messages)[1]);
				expect(placements.filter(placement => placement.placement === "prefix")).toHaveLength(1);
			},
		);
	});
});

type Script = (request: number, stream: AssistantMessageEventStream, session: AgentSession) => void;

function pushDone(stream: AssistantMessageEventStream): void {
	stream.push({ type: "done", reason: "stop", message: ai("ok") });
}
const finish: Script = (_request, stream) => pushDone(stream);

function pushReadCall(stream: AssistantMessageEventStream, id: string): void {
	const toolCall = { type: "toolCall" as const, id, name: "read", arguments: { path: "notes.txt" } };
	const message: AssistantMessage = { ...ai(""), content: [toolCall], stopReason: "toolUse" };
	stream.push({ type: "start", partial: message });
	stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
	stream.push({ type: "done", reason: "toolUse", message });
}

/** Tool loop whose first `reads` requests call `read`; request 2 crosses midnight. */
const midnightToolLoop =
	(reads: number): Script =>
	(request, stream) => {
		if (request > reads) return pushDone(stream);
		if (request === 2) setSystemTime(new Date(2026, 7, 15, 0, 1));
		pushReadCall(stream, `read-${request}`);
	};

describe("date-cwd reminder on the provider wire", () => {
	const cleanups: Array<() => unknown> = [];

	afterEach(async () => {
		// Restore the clock here: an aborted test would otherwise leave every later test file at the faked date.
		setSystemTime();
		clearCustomApis();
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	async function wireHarness(tempDir: TempDir, script: Script, baseUrl = "https://api.example.com/v1") {
		const api = "test-date-cwd-reminder";
		const contexts: Context[] = [];
		let session: AgentSession | undefined;
		registerCustomApi(api, (_model, context) => {
			contexts.push(context);
			const stream = new AssistantMessageEventStream();
			const request = contexts.length;
			queueMicrotask(() => script(request, stream, session!));
			return stream;
		});
		// A remote endpoint by default: a loopback URL turns on append-only context, which pins message identity.
		const model = buildModel({
			id: "date-cwd-reminder",
			name: "Date cwd reminder",
			api,
			provider: "managed-primary",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 1024,
		} as ModelSpec<Api>) as Model<Api>;
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime(model.provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const open = async (options: CreateAgentSessionOptions = {}) => {
			({ session } = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				authStorage,
				modelRegistry,
				settings: Settings.isolated({ "compaction.enabled": false }),
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
				taskDepth: 1,
				agentId: "SubAgent",
				...options,
			}));
			const opened = session;
			cleanups.push(() => opened.dispose());
			return opened;
		};
		return { contexts, open, sent: () => contexts.map(context => wire(context.messages)) };
	}

	it("keeps the date/cwd out of the system prompt and pins the reminder to the first user turn across requests", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		const { contexts, open } = await wireHarness(tempDir, finish, "http://127.0.0.1:8080/v1");
		const session = await open();

		await session.sendUserMessage("first");
		expect(contexts).toHaveLength(1);
		// Open-weight chat templates render tool schemas after the system content, so any
		// per-request byte there invalidates the whole tool-schema cache (#7404).
		const systemPrompt = contexts[0]!.systemPrompt?.join("\n") ?? "";
		expect(systemPrompt).not.toContain("Today");
		expect(systemPrompt).not.toContain("current working directory");
		expect(systemPrompt).not.toContain(formatLocalCalendarDate());
		const firstUser = contexts[0]!.messages[0]!;
		expect(firstUser.role).toBe("user");
		const firstText = JSON.stringify(firstUser.content);
		expect(firstText).toContain("<system-reminder>");
		expect(firstText).toContain(formatLocalCalendarDate());
		expect(firstText).toContain(normalizePromptPath(tempDir.path()));

		// The second request re-emits byte-identical reminder bytes so the prefix stays cached.
		await session.sendUserMessage("second");
		expect(contexts).toHaveLength(2);
		expect(contexts[1]!.messages[0]).toMatchObject({ role: "user", content: firstUser.content });
	});

	it("keeps an earlier steering message byte-identical when the date rolls over mid-turn", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const { contexts, open, sent } = await wireHarness(tempDir, (request, stream, session) => {
			if (request === 1) void session.steer("steered");
			// The next requests are tool continuations with no new user turn.
			if (request === 2) setSystemTime(new Date(2026, 7, 15, 0, 1));
			if (request < 5) pushReadCall(stream, `read-${request}`);
			else pushDone(stream);
		});
		const session = await open({ toolNames: ["read"] });

		setSystemTime(new Date(2026, 7, 14, 23, 59));
		await session.sendUserMessage("first");
		await session.waitForIdle();

		expect(contexts).toHaveLength(5);
		const requests = sent();
		const steerIndex = contexts[1]!.messages.findLastIndex(message => message.role === "user");
		expect(requests[1]![steerIndex]).toContain("steered");
		expectAppendOnly(requests.slice(1));
		const reminder = control(D15, normalizePromptPath(tempDir.path()));
		expect(requests[2]!.at(-1)).toBe(reminder);
		expect(requests[4]!.filter(message => message === reminder)).toHaveLength(1);
	});

	// Both producers hand the reminder injector new copies of every earlier turn on each request.
	it.each([
		{ producer: "a context hook", change: "date" },
		{ producer: "a context hook", change: "cwd" },
		{ producer: "secret obfuscation", change: "date" },
	])(
		"keeps the first user turn byte-identical when the $change changes under $producer",
		async ({ producer, change }) => {
			using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
			const secret = "s3cret-rollover-token";
			await Bun.write(
				tempDir.join("secrets.yml"),
				`- type: plain\n  content: ${secret}\n  mode: replace\n  replacement: "[redacted]"\n`,
			);
			const { contexts, open, sent } = await wireHarness(tempDir, finish);
			const sessionManager = SessionManager.inMemory(tempDir.path());
			const contextHook: ExtensionFactory = pi => {
				pi.on("context", () => undefined);
			};
			const session = await open({
				sessionManager,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"secrets.enabled": producer === "secret obfuscation" ? "on" : "off",
				}),
				extensions: producer === "a context hook" ? [contextHook] : [],
			});

			setSystemTime(new Date(2026, 7, 14, 23, 59));
			await session.sendUserMessage(`first ${secret}`);
			let cwd = tempDir.path();
			if (change === "date") {
				setSystemTime(new Date(2026, 7, 15, 0, 1));
			} else {
				cwd = tempDir.join("moved");
				sessionManager.setCwdWithoutRelocation(cwd);
			}
			await session.sendUserMessage("second");

			expect(contexts).toHaveLength(2);
			const requests = sent();
			if (producer === "secret obfuscation") expect(requests[0]![0]).not.toContain(secret);
			// The turns the provider already saw are resent byte-for-byte; the new value rides on the new turn.
			expectAppendOnly(requests);
			expect(contexts[1]!.messages.at(-1)?.content).toEqual([
				{ type: "text", text: renderDateCwdReminder(change === "date" ? D15 : D14, normalizePromptPath(cwd)) },
				{ type: "text", text: "second" },
			]);
		},
	);

	it("keeps a first message a context hook re-creates on every request byte-identical when the date rolls over mid-run", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const { contexts, open, sent } = await wireHarness(tempDir, midnightToolLoop(3));
		// superpowers' pi extension: its bootstrap goes first, built afresh and stamped per request.
		let stamp = 1_000_000;
		const bootstrapHook: ExtensionFactory = pi => {
			pi.on("context", event => ({
				messages: [
					{ role: "user", content: [{ type: "text", text: "BOOTSTRAP" }], timestamp: stamp++ },
					...event.messages,
				],
			}));
		};
		const session = await open({ toolNames: ["read"], extensions: [bootstrapHook] });

		setSystemTime(new Date(2026, 7, 14, 23, 59));
		await session.sendUserMessage("first");
		await session.waitForIdle();

		expect(contexts).toHaveLength(4);
		const requests = sent();
		expect(requests[0]![0]).toContain("BOOTSTRAP");
		expectAppendOnly(requests);
		const reminder = control(D15, normalizePromptPath(tempDir.path()));
		expect(requests[2]!.at(-1)).toBe(reminder);
		expect(requests[3]!.filter(message => message === reminder)).toHaveLength(1);
	});

	it("keeps the Anthropic cache on the history when the date rolls over under per-call messages a context hook adds", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		await Bun.write(tempDir.join("notes.txt"), "notes");
		const { contexts, open } = await wireHarness(tempDir, midnightToolLoop(4));
		// A hook that pins a note after the first turn and appends a status block, both built
		// afresh on every request with a fixed timestamp, so their keys repeat request to request.
		const perCallHook: ExtensionFactory = pi => {
			pi.on("context", event => ({
				messages: [
					event.messages[0]!,
					{ role: "user", content: [{ type: "text", text: "PINNED NOTE" }], timestamp: 0 },
					...event.messages.slice(1),
					{ role: "user", content: [{ type: "text", text: "STATUS BLOCK" }], timestamp: 0 },
				],
			}));
		};
		const session = await open({ toolNames: ["read"], extensions: [perCallHook] });

		setSystemTime(new Date(2026, 7, 14, 23, 59));
		await session.sendUserMessage("first");
		await session.waitForIdle();
		setSystemTime();

		expect(contexts).toHaveLength(5);
		expect(contexts[0]!.messages.filter(message => isPerCallContextMessage(message))).toHaveLength(2);

		// The same requests as Anthropic bodies: each must cache its history where the next request reads it.
		const anthropicModel = buildModel({
			id: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 64_000,
		} satisfies ModelSpec<"anthropic-messages">);
		const bodies: MessageCreateParams[] = [];
		for (const context of contexts) {
			const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
				bodies.push(JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams);
				return Response.json(
					{ type: "error", error: { type: "invalid_request_error", message: "captured" } },
					{ status: 400 },
				);
			}) as typeof fetch;
			await streamAnthropic(anthropicModel, context, { apiKey: "sk-ant-api-test", fetch: fetchMock })
				.result()
				.catch(() => undefined);
		}
		expect(bodies).toHaveLength(contexts.length);
		const withoutBreakpoints = (message: MessageCreateParams["messages"][number]) =>
			JSON.stringify(message, (key, value) => (key === "cache_control" ? undefined : value));
		const hasBlock = (message: MessageCreateParams["messages"][number], test: (block: object) => boolean) =>
			Array.isArray(message.content) && message.content.some(test);
		for (let request = 1; request < bodies.length; request++) {
			const previous = bodies[request - 1]!.messages;
			const next = bodies[request]!.messages;
			let repeated = 0;
			while (
				repeated < Math.min(previous.length, next.length) &&
				withoutBreakpoints(previous[repeated]!) === withoutBreakpoints(next[repeated]!)
			) {
				repeated++;
			}
			const reusable = previous.findLastIndex(
				(message, index) =>
					index < repeated && hasBlock(message, block => "cache_control" in block && block.cache_control != null),
			);
			const newestToolResult = previous.findLastIndex(message =>
				hasBlock(message, block => "type" in block && block.type === "tool_result"),
			);
			// The next request reads the earlier request's cache at least through its newest tool result.
			expect({ request, readsThroughNewestToolResult: reusable >= newestToolResult }).toEqual({
				request,
				readsThroughNewestToolResult: true,
			});
		}

		// What each request sends as conversation history: everything but the hook's per-call messages.
		const history = contexts.map(context =>
			wire(context.messages.filter(message => !isPerCallContextMessage(message))),
		);
		expectAppendOnly(history);
		const reminder = control(D15, normalizePromptPath(tempDir.path()));
		expect(history[4]!.filter(message => message === reminder)).toHaveLength(1);
	});

	it("resends the first user turn with its own date when the session is reopened on a later day", async () => {
		using tempDir = TempDir.createSync("@pi-date-cwd-reminder-");
		const { contexts, open, sent } = await wireHarness(tempDir, finish);

		// A resumed session and a revived subagent both build a new session over the transcript.
		setSystemTime(new Date(2026, 7, 14, 10));
		const first = await open({ sessionManager: SessionManager.create(tempDir.path(), tempDir.join("sessions")) });
		const sessionFile = first.sessionManager.getSessionFile()!;
		await first.sendUserMessage("first");
		await first.dispose();

		setSystemTime(new Date(2026, 7, 16, 10));
		const reopened = await open({ sessionManager: await SessionManager.open(sessionFile) });
		await reopened.sendUserMessage("second");

		expect(contexts).toHaveLength(2);
		expectAppendOnly(sent());
		expect(contexts[1]!.messages.at(-1)?.content).toEqual([
			{ type: "text", text: renderDateCwdReminder(D16, normalizePromptPath(tempDir.path())) },
			{ type: "text", text: "second" },
		]);
	});

});

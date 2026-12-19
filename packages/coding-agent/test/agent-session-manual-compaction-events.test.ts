import { afterEach, expect, it } from "bun:test";
import { scheduler } from "node:timers/promises";
import { CompactionCancelledError, ManualCompactionNoOpError } from "@oh-my-pi/pi-agent-core/compaction";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type {
	ExtensionFactory,
	ManualCompactionEndEvent,
	ManualCompactionStartEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { toError, withTimeout } from "@oh-my-pi/pi-utils";
import { compactionResult, messageTexts } from "./helpers/agent-session-8";
import { rejectionOf } from "./helpers/rejection";
import { createExtensionSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

async function observeCompactions(settings: Record<string, unknown> = {}, configure?: ExtensionFactory) {
	const events: (ManualCompactionStartEvent | ManualCompactionEndEvent)[] = [];
	const side = createMockModel({ handler: { content: ["Plain summary"] } });
	const { session, mock } = await createExtensionSession(
		pi => {
			pi.on("manual_compaction_start", event => void events.push(event));
			pi.on("manual_compaction_end", event => void events.push(event));
			return configure?.(pi);
		},
		{
			responses: [{ content: ["first reply"] }, { content: ["second reply"] }],
			settings: { "compaction.keepRecentTokens": 1, "compaction.methodOrder": ["soft"], ...settings },
			config: { sideStreamFn: side.stream },
		},
	);
	await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
	await session.prompt("first turn");
	await session.prompt("second turn");
	// The recording handlers are synchronous, but compact() no longer waits for their delivery.
	const recorded = async () => {
		await scheduler.yield();
		return events;
	};
	return { session, recorded, mock };
}

it("reports one result across remote-to-soft fallback and a separate skip on repeat", async () => {
	let attempted = false;
	using remote = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			attempted = true;
			return new Response("unavailable", { status: 400 });
		},
	});
	const { session, recorded } = await observeCompactions({ "compaction.remoteEndpoint": remote.url.href });
	const result = await session.compact(undefined, { mode: "remote" });
	expect(attempted).toBe(true);
	expect(result.summary).toContain("Plain summary");
	const skipped = toError(await rejectionOf(session.compact()));
	expect(skipped).toBeInstanceOf(ManualCompactionNoOpError);
	expect(await recorded()).toEqual([
		{ type: "manual_compaction_start", mode: "remote" },
		{ type: "manual_compaction_end", result, aborted: false },
		{ type: "manual_compaction_start" },
		{ type: "manual_compaction_end", aborted: false, skipped: true, errorMessage: skipped.message },
	]);
});

it("delivers start and end in order when an observer awaits a follow-up behind compaction", async () => {
	const order: string[] = [];
	const ended = Promise.withResolvers<void>();
	const { session, mock } = await observeCompactions({}, pi => {
		pi.on("manual_compaction_start", async () => {
			await pi.sendUserMessage("continue from the summary");
			order.push("follow-up");
		});
		pi.on("session_before_compact", () => void order.push("before"));
		pi.on("manual_compaction_end", () => {
			order.push("end");
			ended.resolve();
		});
	});
	mock.push({ content: ["continued"] });
	await withTimeout(Promise.all([session.compact(), ended.promise]), 2_000, "Observer blocked compaction");
	expect(order).toEqual(["before", "follow-up", "end"]);
	expect(messageTexts(mock.calls.at(-1)!.context.messages)).toContain("continue from the summary");
});

it("delivers a detached result and releases compaction even when custom details cannot be copied", async () => {
	const { session, recorded } = await observeCompactions({}, pi => {
		pi.on("session_before_compact", ({ preparation }) => ({
			compaction: {
				...compactionResult(preparation),
				// The journal can omit this value, but neither structured cloning nor String() works.
				details: { __proto__: null, toJSON: () => undefined },
				preserveData: { note: "saved" },
			},
		}));
	});
	const result = await session.compact();
	expect(session.isCompacting).toBe(false);
	const end = (await recorded())[1];
	expect(end).toMatchObject({ type: "manual_compaction_end", aborted: false, result: { summary: result.summary } });
	if (end?.type !== "manual_compaction_end" || !end.result?.preserveData) throw new Error("Missing compaction data");
	end.result.preserveData.note = "edited";
	expect(result.preserveData).toEqual({ note: "saved" });
});

it("distinguishes a vetoed handoff from one that produces an invalid document", async () => {
	let veto = true;
	const { session, recorded } = await observeCompactions({}, pi => {
		pi.on("session_before_compact", () => (veto ? { cancel: true } : undefined));
	});
	const cancelled = toError(await rejectionOf(session.compact(undefined, { mode: "handoff" })));
	expect(cancelled).toBeInstanceOf(CompactionCancelledError);
	veto = false;
	const failed = toError(await rejectionOf(session.compact(undefined, { mode: "handoff" })));
	expect(failed.message).toContain("invalid document");
	expect(await recorded()).toEqual([
		{ type: "manual_compaction_start", mode: "handoff" },
		{ type: "manual_compaction_end", aborted: true, errorMessage: cancelled.message },
		{ type: "manual_compaction_start", mode: "handoff" },
		{ type: "manual_compaction_end", aborted: false, errorMessage: failed.message },
	]);
});

it("keeps speculation available when the extension only observes manual compaction", async () => {
	const { session, recorded, mock } = await observeCompactions({
		"compaction.enabled": true,
		"compaction.asyncEnabled": true,
		"compaction.thresholdTokens": 50_000,
	});
	const armed = Promise.withResolvers<void>();
	session.subscribeSpeculationState(() => {
		if (session.compactionSpeculation === "armed") armed.resolve();
	});
	mock.push({ content: ["near threshold"], usage: { input: 45_000, output: 100, totalTokens: 45_100 } });
	await session.prompt("continue");
	await withTimeout(armed.promise, 2_000, "Manual listeners prevented speculative compaction from arming");
	expect(await recorded()).toEqual([]);
	await session.extensionRunner!.createContext().compact();
	expect((await recorded()).map(event => event.type)).toEqual(["manual_compaction_start", "manual_compaction_end"]);
});

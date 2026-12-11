import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { refusalDisplayRows } from "../../agent/test/helpers";
import { useSessionHarness } from "./helpers/agent-session-9";

/**
 * Run state drives the agent registry (Agent Hub status, `wait`). A streaming edit
 * abort schedules its recovery run before the aborted run's `agent_end` maintenance
 * settles; that late settle must not report the recovery run idle.
 */
const h = useSessionHarness();

it("reports the streaming-edit recovery run as running, not idle", async () => {
	const reports: { state: string; streaming: boolean }[] = [];
	let atFirstSettle: { lastReport: string | undefined; streaming: boolean } | undefined;
	let providerCalls = 0;
	const gate = Promise.withResolvers<void>();
	h.defer(() => gate.resolve());
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	const extensionRunner = await h.extensions(pi => {
		pi.on("agent_end", () => {
			if (atFirstSettle) return;
			atFirstSettle = { lastReport: reports.at(-1)?.state, streaming: session.agent.state.isStreaming };
			gate.resolve();
		});
	}, sessionManager);
	const { session } = h.create({
		mock: {
			provider: "anthropic",
			// The abort lands before the aborted run reaches the provider, so the recovery run makes
			// the only call; holding it keeps the recovery run streaming until the aborted run settled.
			handler: async (_context, options) => {
				providerCalls++;
				const aborted = Promise.withResolvers<void>();
				options?.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				await Promise.race([gate.promise, aborted.promise]);
				return { content: ["recovered"] };
			},
		},
		settings: { "compaction.enabled": false, "edit.streamingAbort": true },
		sessionManager,
		extensionRunner,
	});
	h.defer(session.subscribeRunState(state => reports.push({ state, streaming: session.agent.state.isStreaming })));
	let aborted = false;
	h.defer(
		session.agent.subscribe(event => {
			if (event.type !== "agent_start" || aborted) return;
			aborted = true;
			// A failed final edit preview aborts the run and schedules a recovery continue.
			session.agent.emitExternalEvent({
				type: "tool_stream_update",
				toolCallId: "call-edit",
				toolName: "edit",
				update: { streaming: false, files: [{ path: "a.ts", error: "anchor mismatch" }] },
			});
		}),
	);

	await session.prompt("Edit the file.");
	await session.waitForIdle();

	expect(providerCalls).toBe(1);
	// The aborted run settled while the recovery run was still streaming.
	expect(atFirstSettle).toEqual({ lastReport: "running", streaming: true });
	expect(reports.filter(report => report.state === "idle" && report.streaming)).toEqual([]);
	expect(reports.at(-1)).toEqual({ state: "idle", streaming: false });
});

it.each(refusalDisplayRows())(
	"notifies later run-state listeners when a %s listener throws",
	async (_label, failure) => {
		const { session } = h.create();
		const reports: string[] = [];
		const first = session.subscribeRunState(state => {
			if (state === "running") throw failure;
		});
		const second = session.subscribeRunState(state => reports.push(state));
		try {
			const outcome = await session.prompt("Complete this turn.").then(
				() => ({ rejected: false }),
				() => ({ rejected: true }),
			);
			await session.waitForIdle();
			expect(reports).toEqual(["running", "idle"]);
			expect(outcome).toEqual({ rejected: false });
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		} finally {
			first();
			second();
		}
	},
);

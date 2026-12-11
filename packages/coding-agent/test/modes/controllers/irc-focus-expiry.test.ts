import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInteractiveModeContext, createSessionStub } from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterAll(() => resetSettingsForTest());

const irc = (id: string, body: string): CustomMessage => ({
	role: "custom",
	customType: "irc:incoming",
	content: body,
	display: true,
	details: { id, from: "Peer", message: body },
	attribution: "agent",
	timestamp: 1,
});

function persist(manager: SessionManager, msg: CustomMessage): void {
	manager.appendCustomMessageEntry(msg.customType, msg.content, msg.display, msg.details, "agent", msg.timestamp);
}

describe("IRC notice deadlines across focus repair", () => {
	let dispose: () => void;
	afterEach(() => {
		dispose?.();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	async function fixture() {
		vi.useFakeTimers();
		const ctx = createInteractiveModeContext({ initialChatRendered: false, toolOutputExpanded: true });
		const manager = ctx.session.sessionManager;
		const workerManager = SessionManager.inMemory(process.cwd());
		ctx.session.buildTranscriptSessionContext = () => manager.buildSessionContext({ transcript: true });
		ctx.session.activeToolExecutionUpdates = () => [];
		const worker = createSessionStub(workerManager, ctx.settings, {
			buildTranscriptSessionContext: () => workerManager.buildSessionContext({ transcript: true }),
			activeToolExecutionUpdates: () => [],
		});
		const registry = new AgentRegistry();
		registry.register({
			id: "Worker",
			displayName: "Worker",
			parentId: MAIN_AGENT_ID,
			kind: "sub",
			status: "running",
			session: worker,
		});
		const lifecycle = new AgentLifecycleManager(registry);
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
		ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
		ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
		ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
		ctx.parkView = helpers.parkView.bind(helpers);
		const controller = new EventController(ctx);
		ctx.eventController = controller;
		const focus = new SessionFocusController(ctx, registry, () => lifecycle);
		Object.defineProperty(ctx, "viewSession", { configurable: true, get: () => focus.target ?? ctx.session });
		dispose = () => {
			focus.dispose();
			ctx.unsubscribe?.();
			controller.dispose();
		};
		await ctx.renderInitialMessages();
		const live = (message: CustomMessage) => controller.handleEvent({ type: "irc_message", message });
		const rows = (marker: string) => ctx.shell.transcript.blocks().filter(block => blockText(block).includes(marker));
		return { ctx, manager, workerManager, focus, live, rows };
	}

	it("omits only elapsed notices on return; later notices expire at their original deadline", async () => {
		const { ctx, manager, workerManager, focus, live, rows } = await fixture();
		const early = irc("1", "EARLY_NOTICE");
		const durable = irc("2", "DURABLE_HISTORY");
		const late = irc("3", "LATER_NOTICE");
		persist(manager, early);
		await live(early);
		persist(manager, durable);
		await ctx.eventController.handleEvent({ type: "message_start", message: durable });
		const [retained] = rows("DURABLE_HISTORY");
		vi.advanceTimersByTime(6_000);
		// A persisted IRC entry can be stamped at append time rather than bus delivery time.
		const recordedLate = { ...late, timestamp: late.timestamp + 100 };
		persist(manager, recordedLate);
		persist(manager, recordedLate);
		await live(late);
		await live(late);
		expect(rows("LATER_NOTICE")).toHaveLength(1);
		persist(workerManager, early); // The worker has the same notice as durable history.
		await focus.focusAgent("Worker");
		vi.advanceTimersByTime(4_001);
		expect(rows("EARLY_NOTICE")).toHaveLength(1);

		await focus.unfocus();
		await live(late); // Redelivery does not append another card or extend its deadline.
		expect(rows("EARLY_NOTICE")).toHaveLength(0);
		expect(rows("DURABLE_HISTORY")).toHaveLength(1);
		expect(rows("DURABLE_HISTORY")[0]).toBe(retained);
		vi.advanceTimersByTime(5_998);
		expect(rows("LATER_NOTICE")).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(rows("LATER_NOTICE")).toHaveLength(0);
		expect(rows("DURABLE_HISTORY")).toHaveLength(1);
		expect(rows("DURABLE_HISTORY")[0]).toBe(retained);
	});

	it("rechecks the deadline at commit and leaves scrolled-off, dropped and disposed notices alone", async () => {
		const { ctx, manager, focus, live, rows } = await fixture();
		const active = irc("a", "ACTIVE_AT_DRAW");
		const history = irc("h", "OLD_SCROLLBACK");
		const removed = irc("d", "REMOVED_BLOCK");
		for (const message of [active, history, removed]) {
			persist(manager, message);
			await live(message);
		}
		await live(irc("relay", "NOT_PERSISTED"));
		// Even a matching bus id must not carry a timer over to changed authoritative content.
		persist(manager, irc("a", "EDITED_HISTORY"));
		const [scrolled] = rows("OLD_SCROLLBACK");
		const [disposed] = rows("REMOVED_BLOCK");
		ctx.shell.transcript.remove(disposed!);
		const retired = vi.spyOn(ctx.shell.transcript, "retired").mockImplementation(block => block === scrolled);
		await focus.focusAgent("Worker");
		retired.mockRestore(); // The worker's terminal history replaced main's native scrollback.
		vi.advanceTimersByTime(9_999);
		let expiredDuringBuild = false;
		const present = ctx.presentMessage;
		ctx.presentMessage = (message, options) => {
			const block = present(message, options);
			if (message.role === "custom" && message.content === active.content) {
				queueMicrotask(() => {
					expiredDuringBuild = ctx.shell.transcript.staged;
					vi.advanceTimersByTime(1);
				});
			}
			return block;
		};
		await focus.unfocus();
		expect(expiredDuringBuild).toBe(true);
		expect(rows("ACTIVE_AT_DRAW")).toHaveLength(0);
		expect(rows("EDITED_HISTORY")).toHaveLength(1);
		expect(rows("REMOVED_BLOCK")).toHaveLength(0);
		expect(rows("NOT_PERSISTED")).toHaveLength(0);
		vi.advanceTimersByTime(10_000);
		expect(rows("OLD_SCROLLBACK")).toHaveLength(1);
	});
});

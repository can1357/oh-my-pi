import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { jsx } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TranscriptBlock } from "../src/ui/shell";
import { initTheme } from "../src/ui/theme/service";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { instrumentRelay, waitFor } from "./collab/helpers/throttled-host";
import {
	type ContextOverrides,
	createInteractiveModeContext,
	renderTranscript,
} from "./helpers/interactive-mode-context";
import { renderRows } from "./helpers/mode-terminal";

/** A fixture context whose transcript helpers are the real {@link UiHelpers}. */
function createHarness(overrides?: ContextOverrides): { ctx: InteractiveModeContext; helpers: UiHelpers } {
	const ctx = createInteractiveModeContext({
		...overrides,
		session: { buildTranscriptSessionContext: () => buildSessionContext([]), ...overrides?.session },
	});
	const helpers = new UiHelpers(ctx);
	ctx.showStatus = helpers.showStatus.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	return { ctx, helpers };
}

const blocks = (ctx: InteractiveModeContext): readonly TranscriptBlock[] => ctx.shell.transcript.blocks();
const blockText = (block: TranscriptBlock | undefined): string =>
	block ? renderRows(() => block.node).join("\n") : "";
const lastText = (ctx: InteractiveModeContext): string => blockText(blocks(ctx).at(-1));
const transcript = (ctx: InteractiveModeContext): string => renderTranscript(ctx).join("\n");

describe("InteractiveMode.showStatus", () => {
	beforeAll(async () => {
		// showStatus uses the global theme instance; renderInitialMessages reads
		// the global Settings (display.collapseCompacted).
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		initTheme();
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	test("coalesces sequential statuses, re-mounts an identical one, and appends after other content", () => {
		const { ctx, helpers } = createHarness();

		helpers.showStatus("STATUS_ONE");
		helpers.showStatus("STATUS_TWO");
		expect(blocks(ctx)).toHaveLength(1);
		expect(lastText(ctx)).toContain("STATUS_TWO");
		expect(lastText(ctx)).not.toContain("STATUS_ONE");

		// A repeated status swaps in a new block: native terminals only toast a node they have not seen.
		const first = blocks(ctx)[0];
		helpers.showStatus("STATUS_TWO");
		expect(blocks(ctx)).toHaveLength(1);
		expect(blocks(ctx)[0]).not.toBe(first);

		ctx.present(() => jsx("text", { text: "OTHER" }));
		helpers.showStatus("STATUS_THREE");
		expect(blocks(ctx)).toHaveLength(3);
		expect(lastText(ctx)).toContain("STATUS_THREE");
		expect(blockText(blocks(ctx)[0])).toContain("STATUS_TWO");
	});

	test("a native state change cannot displace Undo or hide a command result", () => {
		const { ctx } = createHarness();
		using _native = spyOn(ctx.shell, "native").mockReturnValue(true);
		const env = staticEnvironment(currentTheme());
		const tree = () => blocks(ctx).flatMap(block => block.native().map(node => describeTree(node, env)));
		ctx.showStatus("Rewound", { action: { act: "undo", label: "Undo", run: () => {} } });
		ctx.showStatus("Fast mode enabled", { kind: "state" });
		expect(tree()).toMatchObject([{ k: "toast", p: { action: "undo" } }]);

		ctx.showStatus("File: note.md\nLines: 5", { kind: "receipt" });
		ctx.showStatus("Copied", { kind: "receipt" });
		expect(tree()).toMatchObject([
			{ k: "toast", p: { action: "undo" } },
			{ k: "row", p: { tone: "info" } },
			{ k: "toast", p: { tone: "success" } },
		]);
		expect(transcript(ctx)).toContain("File: note.md");
		ctx.showStatus("Press again", { kind: "hint" });
		expect(tree().at(-1)).toMatchObject({ k: "toast", p: { tone: "info" } });
	});

	test("settled progress removes only its own line, including on failure", async () => {
		const { ctx } = createHarness();
		using _native = spyOn(ctx.shell, "native").mockReturnValue(true);
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		ctx.showStatus("Loading accounts", { until: first.promise });
		ctx.showStatus("Checking resets", { until: second.promise });
		ctx.showStatus("Unrelated result");
		expect(transcript(ctx)).toContain("Loading accounts");
		first.resolve();
		await first.promise;
		expect(transcript(ctx)).not.toContain("Loading accounts");
		expect(transcript(ctx)).toContain("Checking resets");
		second.reject(new Error("offline"));
		await expect(second.promise).rejects.toThrow("offline");
		expect(transcript(ctx)).not.toContain("Checking resets");
		expect(transcript(ctx)).toContain("Unrelated result");
	});

	test("text terminals still display state changes", () => {
		const { ctx } = createHarness();
		ctx.showStatus("Fast mode enabled", { kind: "state" });
		expect(lastText(ctx)).toContain("Fast mode enabled");
	});

	test("a keyed status updates its line across notices but appends once other content follows", () => {
		const { ctx, helpers } = createHarness();

		helpers.showStatus("Connecting…", { key: "k" });
		helpers.showStatus("NOTICE_A", { collapse: false });
		helpers.showStatus("NOTICE_B", { collapse: false });
		helpers.showStatus("Connected", { key: "k" });
		// Notices in between survive, and the keyed line is rewritten rather than duplicated.
		const startup = transcript(ctx);
		expect(blocks(ctx)).toHaveLength(3);
		expect(startup).toContain("NOTICE_A");
		expect(startup).toContain("NOTICE_B");
		expect(startup).toContain("Connected");
		expect(startup).not.toContain("Connecting…");

		// Once the conversation moves on, the old line may be in scrollback: append a fresh one.
		ctx.present(() => jsx("text", { text: "OTHER" }));
		helpers.showStatus("Reconnecting…", { key: "k" });
		expect(blocks(ctx)).toHaveLength(5);
		expect(lastText(ctx)).toContain("Reconnecting…");
		expect(blockText(blocks(ctx)[0])).toContain("Connected");
	});

	test("a collab host replaces its reconnecting notice when the relay recovers", async () => {
		const { ctx } = createHarness();
		const host = new CollabHost(ctx);
		const relay = installInMemoryRelay();
		try {
			const probe = instrumentRelay(relay, { throttle: false });
			await host.start("ws://localhost:8788");
			expect(transcript(ctx)).not.toContain("Collab relay reconnected");

			probe.hostSocket().close();
			await waitFor(() => !host.relayConnected, "host did not see the relay disconnect");
			expect(transcript(ctx)).toContain("reconnecting…");
			ctx.showStatus("Unrelated status", { collapse: false });

			await waitFor(() => host.relayConnected, "host did not reconnect to the relay");
			const recovered = transcript(ctx);
			expect(recovered).not.toContain("reconnecting…");
			expect(recovered).toContain("Collab relay reconnected");
			expect(recovered).toContain("Unrelated status");
		} finally {
			try {
				await host.stop("test done");
			} finally {
				uninstallInMemoryRelay();
			}
		}
	});

	test("a collab guest clears its reconnecting notice once the host snapshot is restored", async () => {
		// The welcome's state lists the host's queued messages, so the host's session has to answer for them.
		const { ctx: hostCtx } = createHarness({
			session: {
				emitNotice: () => {},
				getQueuedMessageTexts: () => ({ steering: [], followUp: [], liveSteered: 0 }),
			},
		});
		const { ctx: guestCtx } = createHarness({
			session: {
				switchSession: async () => true,
				newSession: async () => true,
				agent: { setThinkingLevel: () => {}, setDisableReasoning: () => {} },
			},
			eventController: {
				resetTranscriptAnchors: () => {},
				takeDisplaceableComponents: () => [],
				inheritTurnUsage: () => {},
				dispatchMainEvent: async () => {},
				reconcileMainRun: () => {},
				reconcileHostViewActivity: async () => {},
				resetMainRun: () => {},
			},
			resetObserverRegistry: () => {},
			syncRunningSubagentBadge: () => {},
		});
		guestCtx.setCollabGuest = guest => {
			Object.assign(guestCtx, { collabGuest: guest });
		};
		const host = new CollabHost(hostCtx);
		const guest = new CollabGuestLink(guestCtx);
		const relay = installInMemoryRelay();
		const connect = spyOn(relay, "connect");
		try {
			await host.start("ws://localhost:8788");
			await guest.join(host.link);
			const guestSocket = connect.mock.calls.find(([socket]) => socket.role === "guest")?.[0];
			if (!guestSocket) throw new Error("relay did not see a guest connection");
			guestSocket.close();
			await waitFor(() => lastText(guestCtx).includes("reconnecting…"), "guest did not show a retry notice");
			await waitFor(() => lastText(guestCtx).includes("Reconnected to collab session"), "guest did not recover");
			expect(transcript(guestCtx)).not.toContain("reconnecting…");
		} finally {
			try {
				await guest.leave("test done").finally(() => host.stop("test done"));
			} finally {
				uninstallInMemoryRelay();
			}
		}
	});

	test("rebuilding the transcript keeps startup notifications and the optimistic user signature (#783)", async () => {
		const { ctx, helpers } = createHarness();
		ctx.optimisticUserMessageSignature = "hello\u00001";

		helpers.showWarning("startup notification probe");
		await helpers.renderInitialMessages({ preserveExistingChat: true });
		helpers.renderSessionContext(buildSessionContext([]));

		expect(transcript(ctx)).toContain("startup notification probe");
		// message_start owns the signature: it guards the in-progress draft during an optimistic send.
		expect(ctx.optimisticUserMessageSignature).toBe("hello\u00001");
	});
});

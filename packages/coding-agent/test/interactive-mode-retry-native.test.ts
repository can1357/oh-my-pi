import { describe, expect, it } from "bun:test";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { nativeShell } from "./helpers/native-shell";
import { useModeHarness } from "./helpers/tcodingagen19";

const failure = {
	stopReason: "error",
	errorMessage: "Provider stream stalled while waiting for the next event",
} satisfies MockResponse;

describe("manual retry in Tern", () => {
	const mock = createMockModel();
	const h = useModeHarness({
		agent: {
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn(model, context, options) {
				const trace = h.session.requests.begin(model);
				return mock.stream(model, context, { ...options, ...trace.instrument(options ?? {}) });
			},
		},
		session: () => ({ settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }) }),
	});

	async function start() {
		mock.reset();
		await h.mode.init({ suppressWelcomeIntro: true });
		await h.mode.shell.stop();
		return nativeShell(h.mode.shell);
	}

	async function failTurn(prompt = "Run the task", errorMessage = failure.errorMessage) {
		mock.push({ ...failure, errorMessage });
		await h.session.prompt(prompt);
		await h.session.waitForIdle();
	}

	it.each(["card", "F5"])("removes the failed card when retry starts via %s", async action => {
		await using ui = await start();
		await failTurn();
		const retry = ui.node("row", "retry");
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		mock.push(async () => {
			started.resolve();
			await finish.promise;
			return { content: ["Recovered reply"] };
		});
		try {
			if (action === "card") ui.click("row", "retry");
			else ui.type("\x1b[15~");
			await started.promise;
			expect(JSON.stringify(ui.tree("main"))).not.toContain('"omp.error"');
			expect(() => ui.get(retry.id)).toThrow();
		} finally {
			finish.resolve();
			await h.session.waitForIdle();
		}
		expect(JSON.stringify(ui.tree("main"))).toContain("Recovered reply");
		h.mode.rebuildChatFromMessages();
		const rebuilt = JSON.stringify(ui.tree("main"));
		expect(rebuilt).toContain("Recovered reply");
		expect(rebuilt).not.toContain('"omp.error"');
	});

	it("does not retry a newer failed turn when an older card is clicked", async () => {
		await using ui = await start();
		await failTurn("First task", "First task failed");
		const old = ui.node("row", "retry");
		await failTurn("Second task", "Second task failed");

		mock.push({ content: ["Second task recovered"] });
		ui.send({ ev: "action", sf: ui.sf, id: old.id, act: "retry" });
		await h.session.waitForIdle();
		expect(mock.calls).toHaveLength(2);

		const current = [...ui.tern.doc(ui.sf).nodes.values()].find(
			node => node.p.role === "omp.error.action" && node.id !== old.id && node.id.endsWith("/retry"),
		);
		if (!current) throw new Error("Missing the second failed request's Retry action");
		ui.send({ ev: "action", sf: ui.sf, id: current.id, act: "retry" });
		await h.session.waitForIdle();
		const main = JSON.stringify(ui.tree("main"));
		expect(main).toContain("Second task recovered");
		expect(main).toContain("First task failed");
		expect(main).not.toContain("Second task failed");
	});

	it.each([
		{ action: "old card", restarts: false },
		{ action: "F5", restarts: true },
	])("only global F5 can restart the background result's request ($action)", async ({ action, restarts }) => {
		await using ui = await start();
		await failTurn();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		mock.push(async (_context, options) => {
			started.resolve();
			await finish.promise;
			return options?.stallSignal?.aborted ? failure : { content: ["Handled background result"] };
		});
		const delivery = h.session.sendCustomMessage(
			{ customType: "async-result", content: "Background job finished", display: false, attribution: "agent" },
			{ deliverAs: "aside" },
		);
		try {
			await started.promise;
			const live = h.session.requests.live;
			if (!live) throw new Error("The job result did not start a provider request");
			if (action === "F5") ui.type("\x1b[15~");
			else ui.click("row", "retry");
			expect(live.restarting).toBe(restarts);
		} finally {
			finish.resolve();
			await h.session.waitForIdle();
		}
		expect(await delivery).toBe(true);
		const main = JSON.stringify(ui.tree("main"));
		if (restarts) {
			expect(main).not.toContain("Handled background result");
			expect(main.match(/"omp.error"/g)).toHaveLength(2);
		} else {
			expect(main).toContain("Handled background result");
			expect(main.match(/"omp.error"/g)).toHaveLength(1);
		}
	});

	it("places a silence note before its own failed request card, not between two cards", async () => {
		await using ui = await start();
		h.mode.presentAssistant({ ...createAssistantMessage(""), ...failure, longestSilenceMs: 180_000 });
		h.mode.presentAssistant({ ...createAssistantMessage(""), ...failure, errorMessage: "Another request failed" });

		const main = JSON.stringify(ui.tree("main"));
		const note = main.indexOf("stream silent 3m");
		expect(note).toBeGreaterThanOrEqual(0);
		expect(note).toBeLessThan(main.indexOf('"omp.error"'));
		expect(main).toContain("Another request failed");
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BtwController, runOutcome } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { BtwHistoryStore } from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { type RichText, flattenRichText } from "@oh-my-pi/pi-wire";
import { finalizeSubagentLifecycle } from "@oh-my-pi/pi-coding-agent/task/executor";
import { DEFAULT_FIGURE_CELL } from "../src/ui/transcript/figures";
import { agentsThreadService } from "../src/thread/services/agents";
import { identityThreadService } from "../src/thread/services/identity";
import { SubagentWorker } from "../src/thread/subagent-worker";
import type { ThreadService } from "../src/thread/services";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { AgentsProbe, AgentsProbeGlobals } from "./fixtures/agents-bridge-worker";
import { btwShellMembers, inlineText, nodeText } from "./helpers/btw-ui";
import { mirrorOf, useAgentGlobals, waitFor } from "./helpers/t-coding-agen-34";

const cleanups = useAgentGlobals();

/** A real session whose run waits inside a tool, and whose side turns the test answers one by one. */
interface Rig {
	readonly session: AgentSession;
	readonly model: MockModel;
	readonly side: MockModel;
	readonly answers: PromiseWithResolvers<MockResponse>[];
	/** Starts the run and resolves once its tool holds it. */
	work(): Promise<void>;
	/** Lets the held tool, and with it the run, finish. */
	release(): void;
	run?: Promise<unknown>;
}

describe("/btw and asides per agent, on real sessions with mock models", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	const controllers: BtwController[] = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-btw-agents-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
	});
	afterEach(async () => {
		// Flushes the histories while their directory exists.
		for (const controller of controllers.splice(0)) await controller.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	function rig(id: string): Rig {
		const held = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const hold: AgentTool = {
			name: "hold",
			label: "Hold",
			description: "Blocks until released",
			parameters: type({}),
			execute: async (_id, _params, signal) => {
				held.resolve();
				await untilAborted(signal, () => released.promise);
				return { content: [{ type: "text", text: "RELEASED" }] };
			},
		};
		const model = createMockModel({
			provider: "openai",
			id: "gpt-test",
			responses: [{ content: [{ type: "toolCall", name: "hold", arguments: {} }] }],
			handler: { content: [`${id} done`] },
		});
		const answers: PromiseWithResolvers<MockResponse>[] = [];
		const side = createMockModel({
			provider: "openai",
			id: "gpt-test",
			handler: (_context, options) => {
				const answer = Promise.withResolvers<MockResponse>();
				answers.push(answer);
				return untilAborted(options?.signal, () => answer.promise);
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", "openai/gpt-test");
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: [`You are ${id}`], tools: [hold], messages: [] },
				convertToLlm,
				streamFn: model.stream,
			}),
			sessionManager: SessionManager.create(tempDir.path(), path.join(tempDir.path(), id)),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([[hold.name, hold]]),
			sideStreamFn: side.stream,
		});
		cleanups.push(() => session.dispose());
		const self: Rig = {
			session,
			model,
			side,
			answers,
			work: async () => {
				self.run = session.prompt(`${id} task`);
				await held.promise;
			},
			release: () => released.resolve(),
		};
		return self;
	}

	/** The controller over `main`, wired to its run as `InteractiveMode` does, and the view switch. */
	function host(main: Rig) {
		let rich: RichText = [];
		const composer = {
			pendingImages: [],
			pendingImageLinks: [],
			tabIdle: () => false,
			richText: () => rich,
			setRichText: (next: RichText) => {
				rich = next;
			},
		};
		const ctx = {
			...btwShellMembers(new Shell()),
			keybindings: KeybindingsManager.inMemory(),
			session: main.session,
			sessionManager: main.session.sessionManager,
			viewSession: main.session as AgentViewSession,
			focusedAgentId: undefined as string | undefined,
			settings: Settings.isolated({ steeringTarget: "aside" }),
			figureDisplay: {
				showImages: () => false,
				renderSvg: () => false,
				renderEmbeds: () => false,
				figureCell: () => DEFAULT_FIGURE_CELL,
				figureRows: () => undefined,
			},
			composer,
			showStatus: () => {},
			showError: (message: string) => errors.push(message),
		};
		const errors: string[] = [];
		const controller = new BtwController(ctx as unknown as InteractiveModeContext);
		controllers.push(controller);
		main.session.subscribe(event => {
			if (event.type === "agent_end" && !main.session.isRunActive)
				controller.endWorkingSpan(runOutcome(event.messages.findLast(message => message.role === "assistant")));
		});
		const view = async (id?: string, session: AgentViewSession = main.session) => {
			ctx.focusedAgentId = id;
			ctx.viewSession = session;
			ctx.shell.transcript.clear();
			await controller.placeNotes();
		};
		const cards = () =>
			ctx.shell.transcript
				.blocks()
				.map(block => nodeText(block.node))
				.join("\n");
		return {
			controller,
			view,
			cards,
			errors,
			inline: () => inlineText(ctx.shell),
			draft: () => flattenRichText(rich),
		};
	}

	const said = (text: string) => ({ question: text, draft: { text } });
	const sees = (rig: Rig, text: string) =>
		rig.model.calls.some(call => JSON.stringify(call.context.messages).includes(text));

	it("answers a /btw in main and two subagents at once, each from its own context", async () => {
		const [main, a, b] = [rig("Main"), rig("Alpha"), rig("Beta")];
		await Promise.all([main.work(), a.work(), b.work()]);
		const { controller, view, inline, errors } = host(main);
		expect(await controller.start("Main question?")).toBe(true);
		await view("Alpha", a.session);
		expect(await controller.start("Alpha question?")).toBe(true);
		await view("Beta", b.session);
		expect(await controller.start("Beta question?")).toBe(true);
		await waitFor(() => [main, a, b].every(({ answers }) => answers.length === 1));
		for (const [id, { side }] of [
			["Main", main],
			["Alpha", a],
			["Beta", b],
		] as const) {
			const asked = JSON.stringify(side.calls[0]!.context.messages);
			expect(asked).toContain(`${id} task`);
			expect(asked).toContain(`${id} question?`);
		}

		b.answers[0]!.resolve({ content: ["Beta answer"] });
		a.answers[0]!.resolve({ content: ["Alpha answer"] });
		main.answers[0]!.resolve({ content: ["Main answer"] });
		await waitFor(() => inline().includes("Beta answer"));
		await view("Alpha", a.session);
		await waitFor(() => inline().includes("Alpha answer"));
		await view();
		await waitFor(() => inline().includes("Main answer"));
		await controller.flush();
		for (const [{ session }, scope, answer] of [
			[main, undefined, "Main answer"],
			[a, a.session.sessionId, "Alpha answer"],
			[b, b.session.sessionId, "Beta answer"],
		] as const) {
			const store = await BtwHistoryStore.open(session.sessionManager.getArtifactsDir()!, scope);
			expect(store.getRecords().map(record => [record.answer, record.status])).toEqual([[answer, "complete"]]);
		}
		// Side questions stay out of every transcript.
		for (const agent of [main, a, b]) {
			agent.release();
			await agent.run;
			expect(sees(agent, "question?")).toBe(false);
		}
		expect(errors).toEqual([]);
	});

	it("steers the subagent an aside was sent to, with main on screen by then", async () => {
		const [main, worker] = [rig("Main"), rig("Worker")];
		await Promise.all([main.work(), worker.work()]);
		const { controller, view, cards, errors } = host(main);
		await view("Worker", worker.session);
		expect(await controller.askWhileWorking(said("also check the footer"))).toBe(true);
		await view();
		await waitFor(() => worker.answers.length === 1);
		worker.answers[0]!.resolve({ content: ["<inject>Check the footer.</inject> On it."] });
		await waitFor(() => worker.session.getQueuedMessages().steering.length === 1);
		worker.release();
		main.release();
		await Promise.all([worker.run, main.run]);
		expect(sees(worker, "Check the footer.")).toBe(true);
		expect(sees(main, "Check the footer.")).toBe(false);
		await view("Worker", worker.session);
		expect(cards()).toContain("also check the footer");
		expect(errors).toEqual([]);
	});

	it("sends undecided messages to the subagent, in order, once its run really ends", async () => {
		const [main, worker] = [rig("Main"), rig("Worker")];
		await Promise.all([main.work(), worker.work()]);
		const { controller, view, draft, errors } = host(main);
		expect(await controller.askWhileWorking(said("main aside"))).toBe(true);
		await view("Worker", worker.session);
		await controller.askWhileWorking(said("FIRST"));
		await controller.askWhileWorking(said("SECOND"));
		await waitFor(() => worker.answers.length === 1 && main.answers.length === 1);
		worker.release();
		await worker.run;
		await waitFor(() => sees(worker, "SECOND"));
		await worker.session.waitForIdle();
		const users = worker.session.messages
			.filter(message => message.role === "user")
			.map(message => JSON.stringify(message));
		expect(users).toHaveLength(3);
		expect(users[1]).toContain("FIRST");
		expect(users[2]).toContain("SECOND");
		// Main still works, its aside untouched.
		expect(main.side.calls[0]!.options!.signal!.aborted).toBe(false);
		expect(sees(main, "FIRST")).toBe(false);
		expect(draft()).toEqual([]);
		expect(errors).toEqual([]);
	});

	it("does not park a finished subagent while it works on a message sent as its run ended", async () => {
		const worker = rig("Worker");
		const registry = AgentRegistry.global();
		registry.register({
			id: "Worker",
			displayName: "Worker",
			kind: "sub",
			session: worker.session,
			sessionFile: path.join(tempDir.path(), "worker.jsonl"),
			status: "running",
		});
		cleanups.push(registry.syncSessionStatus("Worker", worker.session));
		// The run that message opened is already under way when the task runner settles the one before it.
		await worker.work();
		await finalizeSubagentLifecycle({
			id: "Worker",
			session: worker.session,
			aborted: false,
			keepAlive: true,
			isolated: false,
			agentIdleTtlMs: 20,
			maxIdleAgents: 0,
			reviveSession: async () => worker.session,
		});
		expect(registry.get("Worker")?.status).toBe("running");
		await Bun.sleep(80);
		expect(registry.get("Worker")?.session).toBe(worker.session);
		expect(worker.session.runStartedAt).toBeDefined();
		worker.release();
		await worker.run;
		await waitFor(() => registry.get("Worker")?.status === "parked");
	});

	it("leaves an undecided message on its card, unsent, when the subagent is interrupted", async () => {
		const [main, worker] = [rig("Main"), rig("Worker")];
		await Promise.all([main.work(), worker.work()]);
		const { controller, view, cards, draft } = host(main);
		await view("Worker", worker.session);
		await controller.askWhileWorking(said("check the footer"));
		await waitFor(() => worker.answers.length === 1);
		await view();
		await worker.session.abort();
		await waitFor(() => worker.side.calls[0]!.options!.signal!.aborted);
		expect(draft()).toEqual([]);
		await view("Worker", worker.session);
		expect(cards()).toContain("check the footer");
		expect(cards()).toContain("Not sent");
		expect(worker.session.messages.filter(message => message.role === "user")).toHaveLength(1);
		await controller.flush();
		const { sessionManager, sessionId } = worker.session;
		const store = await BtwHistoryStore.open(sessionManager.getArtifactsDir()!, sessionId);
		expect(store.getRecords().map(record => record.status)).toEqual(["cancelled"]);
	});

	it("keeps an aside sent after a subagent took its prompt but before its run opened", async () => {
		const [main, worker] = [rig("Main"), rig("Worker")];
		await main.work();
		const start = Promise.withResolvers<void>();
		const prompt = worker.session.agent.prompt.bind(worker.session.agent) as (...args: unknown[]) => Promise<void>;
		vi.spyOn(worker.session.agent, "prompt").mockImplementation(async (...args: unknown[]) => {
			await start.promise;
			return prompt(...args);
		});
		const working = worker.work();
		await waitFor(() => worker.session.isStreaming);
		expect(worker.session.runStartedAt).toBeUndefined();

		const { controller, view } = host(main);
		await view("Worker", worker.session);
		expect(await controller.askWhileWorking(said("also check the footer"))).toBe(true);
		start.resolve();
		await working;
		await waitFor(() => worker.answers.length === 1);
		expect(worker.side.calls[0]!.options!.signal!.aborted).toBe(false);
		worker.answers[0]!.resolve({ content: ["<inject>Check the footer.</inject>"] });
		await waitFor(() => worker.session.getQueuedMessages().steering.length === 1);
	});

	it("ends the asides of a killed subagent, whose run closes without an end event", async () => {
		const [main, worker] = [rig("Main"), rig("Worker")];
		await Promise.all([main.work(), worker.work()]);
		const registry = AgentRegistry.global();
		registry.register({ id: "Worker", displayName: "Worker", kind: "sub", session: worker.session });
		const { controller, view, cards, draft } = host(main);
		await view("Worker", worker.session);
		await controller.askWhileWorking(said("FIRST"));
		await controller.askWhileWorking(said("SECOND"));
		await view();
		// The run is still open and reports no end: only the registry says the agent is gone.
		registry.setStatus("Worker", "aborted");
		expect(worker.side.calls[0]!.options!.signal!.aborted).toBe(true);
		expect(worker.side.calls).toHaveLength(1);
		expect(draft()).toEqual([]);
		await view("Worker", worker.session);
		expect(cards().match(/Not sent/g)).toHaveLength(2);
		expect(cards()).toMatch(/FIRST.*SECOND/s);
		await controller.flush();
	});

	it("steers a subagent homed on a worker thread through its mirror", async () => {
		const ready = Promise.withResolvers<AgentsProbe>();
		const probeService: ThreadService = {
			name: "agents-probe",
			globals: (): AgentsProbeGlobals => ({ ready: received => ready.resolve(received) }),
		};
		const thread = new SubagentWorker({
			entry: new URL("./fixtures/agents-bridge-worker.ts", import.meta.url),
			services: [identityThreadService, agentsThreadService, probeService],
			initTimeoutMs: 60_000,
		});
		cleanups.push(() => thread.terminate("test end"));
		await thread.ready;
		const probe = await ready.promise;
		await probe.open("W1", { gated: true });
		const remote = mirrorOf(AgentRegistry.global().get("W1")!.session);
		const main = rig("Main");
		const { controller, view, errors } = host(main);
		const running = remote.prompt("worker task");
		await waitFor(() => remote.isStreaming);
		await view("W1", remote);
		// The fixture's side model passes every message on as `Check the footer.`
		expect(await controller.askWhileWorking(said("also check the footer"))).toBe(true);
		await waitFor(() => remote.getQueuedMessages().steering.length === 1);
		await probe.openGate();
		await running;
		await waitFor(() =>
			remote.messages.some(message => message.role === "custom" && message.content === "Check the footer."),
		);
		await controller.flush();
		expect(main.session.messages).toEqual([]);
		expect(errors).toEqual([]);
	});
});

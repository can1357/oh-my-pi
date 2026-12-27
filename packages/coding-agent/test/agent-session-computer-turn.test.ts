/**
 * Contract: computer runs keep the display awake for the whole agent turn (the `power.sleepPrevention` in-flight
 * bracket), however long its non-computer steps take, and the turn's end lets the display sleep at once; the next
 * turn holds it again. A dialog waiting for the user's answer ends the turn's hold until it settles, and a subagent
 * marks no turns, so its runs keep the native grace period.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentPauseGate, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { useSessionHarness } from "./helpers/agent-session-8";

const emptySchema = type({});
function tool(name: string, run: () => Promise<string>): AgentTool {
	const execute = async () => ({ content: [{ type: "text", text: await run() }], details: undefined });
	return { name, label: name, description: name, parameters: emptySchema, execute } as AgentTool;
}

const step: MockResponse = { content: [{ type: "toolCall", name: "step", arguments: {} }], stopReason: "toolUse" };
const done: MockResponse = { content: ["done"] };
const slow: MockResponse = { content: ["slow"], delayMs: 5_000 };

describe("AgentSession computer display hold per turn", () => {
	let unregister: (() => void) | undefined;
	afterEach(() => {
		agentPauseGate.resume();
		unregister?.();
	});
	const harness = useSessionHarness();

	/** Turns whose end released the display; dialogs' resumes as `from->turn`; per step: held turn and releases so far. */
	const releases: number[] = [];
	const resumes: string[] = [];
	const steps: Array<{ turn: number | undefined; releases: number }> = [];

	function createSession(responses: MockResponse[], agentKind: "main" | "sub" = "main") {
		releases.length = resumes.length = steps.length = 0;
		const fixture = { streaming: Promise.withResolvers<void>() };
		const mock = createMockModel({ responses });
		const { session } = harness.create({
			mock,
			// A non-computer step of the turn (a build, a long read): it never touches the computer session.
			tools: [
				tool("step", async () => {
					steps.push({ turn: computerTurnInFlight(owner), releases: releases.length });
					return "stepped";
				}),
			],
			agent: {
				streamFn: (model, context, options) => {
					fixture.streaming.resolve();
					return mock.stream(model, context, options);
				},
			},
			config: { agentKind },
		});
		const owner = session.getEvalKernelOwnerId();
		unregister = registerComputerController(owner, {
			run: () => Promise.reject(new Error("not used")),
			capabilities: async () => undefined,
			releaseDisplay: turn => releases.push(turn),
			resumeDisplay: (from, turn) => resumes.push(`${from}->${turn}`),
			reset: async () => {},
			close: async () => {},
		});
		return { session, fixture, held: () => computerTurnInFlight(owner) };
	}

	const at = (turn: number | undefined, releases: number) => ({ turn, releases });
	it.each([
		{ kind: "main" as const, held: [at(1, 0), at(1, 0), at(2, 1)], released: [1, 2] },
		// A subagent marks no turn, so its runs keep the grace period.
		{ kind: "sub" as const, held: [at(undefined, 0), at(undefined, 0), at(undefined, 0)], released: [] },
	])("holds through every step of a $kind turn until its end, and again next turn", async test => {
		const { session, held } = createSession([step, step, done, step, done], test.kind);
		await session.prompt("go");
		await session.prompt("again");
		expect({ steps, releases }).toEqual({ steps: [...test.held], releases: [...test.released] });
		expect(held()).toBeUndefined();
	});

	it("releases the display hold once a paused agent parks, and resumes it before the next tool", async () => {
		const { session, held } = createSession([{ ...step, delayMs: 50 }, done]);
		const parked = Promise.withResolvers<void>();
		const waitUntilResumed = agentPauseGate.waitUntilResumed.bind(agentPauseGate);
		spyOn(agentPauseGate, "waitUntilResumed").mockImplementation(signal => {
			parked.resolve();
			return waitUntilResumed(signal);
		});
		let paused = false;
		session.agent.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant" && !paused) {
				paused = agentPauseGate.pause();
				expect(held()).toBe(1);
			}
		});
		const running = session.prompt("go");
		await parked.promise;
		expect(session.agent.isPaused).toBe(true);
		expect(steps).toEqual([]);
		expect(held()).toBeUndefined();
		agentPauseGate.resume();
		await running;
		expect(steps).toEqual([{ turn: 2, releases: 1 }]);
		expect(resumes).toEqual(["1->2"]);
		expect(releases).toEqual([1, 2]);
	});

	it("releases at an interrupt while the prompt's setup is still unwinding", async () => {
		const entered = Promise.withResolvers<void>();
		const unblock = Promise.withResolvers<void>();
		spyOn(harness.modelRegistry, "getApiKey").mockImplementation(async () => {
			entered.resolve();
			await unblock.promise;
			return "test-key";
		});
		const { session, held } = createSession([done]);
		const running = session.prompt("go").catch(() => undefined);
		await entered.promise;
		expect(held()).toBe(1);
		await session.abort();
		expect(held()).toBeUndefined();
		expect(releases).toEqual([1]);
		unblock.resolve();
		await running;
		expect(releases).toEqual([1]);
	});

	it("ends the hold while any dialog is open, holds again once the last settles, and releases at interrupts", async () => {
		const { session, fixture, held } = createSession([slow, slow]);
		const openDialog = () => {
			const answer = Promise.withResolvers<void>();
			const settled = session.waitForUser(() => answer.promise);
			return () => {
				answer.resolve();
				return settled;
			};
		};
		let running = session.prompt("go").catch(() => undefined);
		await fixture.streaming.promise;
		expect(held()).toBe(1);
		await openDialog()();
		expect(held()).toBe(2);

		const settleFirst = openDialog();
		const settleSecond = openDialog();
		expect(releases).toEqual([1, 2]);
		await settleFirst();
		expect(held()).toBeUndefined();
		await settleSecond();
		expect(held()).toBe(3);
		expect(resumes).toEqual(["1->2", "2->3"]);

		// A dialog still open when the user interrupts the turn settles with no prompt in flight.
		const settleThird = openDialog();
		await session.abort();
		await running;
		await settleThird();
		expect(held()).toBeUndefined();
		expect(releases).toEqual([1, 2, 3]);

		// A prompt started while a dialog is open begins a fresh turn, resuming no run; an interrupt releases it.
		const settleFourth = openDialog();
		fixture.streaming = Promise.withResolvers<void>();
		running = session.prompt("again").catch(() => undefined);
		await fixture.streaming.promise;
		expect(held()).toBeUndefined();
		await settleFourth();
		expect(held()).toBe(4);
		await session.abort();
		await running;
		expect(releases).toEqual([1, 2, 3, 4]);
		expect(resumes).toEqual(["1->2", "2->3"]);
	});

	it("holds again once a dialog leaves the screen unanswered, whenever it settles", async () => {
		const { session, fixture, held } = createSession([slow]);
		const running = session.prompt("go").catch(() => undefined);
		await fixture.streaming.promise;
		const answer = Promise.withResolvers<string>();
		let onScreen = (_shown: boolean) => {};
		const settled = session.waitForUser(report => {
			onScreen = report;
			return answer.promise;
		});
		expect(held()).toBeUndefined();
		expect(session.userWaits?.since).toBeNumber();
		onScreen(false);
		expect(held()).toBe(2);
		expect(session.userWaits?.since).toBeUndefined();
		answer.resolve("late");
		expect(await settled).toBe("late");
		// Nothing a settled dialog reports counts any more.
		onScreen(true);
		expect(held()).toBe(2);
		expect(session.userWaits?.since).toBeUndefined();
		await session.abort();
		await running;
	});
});

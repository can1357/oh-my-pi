/**
 * Contract: `sendUserMessage` returns the promise it always did (queued at queueing, a message that starts a turn at
 * that turn's end) and `admitted` on it, which settles as soon as the session admitted the message (its turn started
 * its setup, or it landed on a steer, follow-up or aside queue) and rejects when the session refused it before
 * admission. A relay tells "arrived" from "done" without waiting for the turn, and still learns of a refusal.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	harnessDir,
} from "./helpers/t-agent-session-7";

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

/** A first model request that stays open until `end()`, with `started` once it is parked there. */
function parkedRequest() {
	const started = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	const respond = async (): Promise<MockResponse> => {
		started.resolve();
		await ended.promise;
		return reply("first done");
	};
	return { respond, started: started.promise, end: ended.resolve };
}

/** Whether `promise` has settled once the microtasks pending now have run (one event-loop turn, no wall-clock wait). */
async function settledNow(promise: Promise<unknown>): Promise<boolean> {
	let settled = false;
	void promise.then(
		() => {
			settled = true;
		},
		() => {
			settled = true;
		},
	);
	const turn = Promise.withResolvers<void>();
	setImmediate(turn.resolve);
	await turn.promise;
	return settled;
}

describe("AgentSession.sendUserMessage admitted", () => {
	it("settles admitted for a queued message while the turn it joined is still running", async () => {
		const turn = parkedRequest();
		const { session } = createTestSession({
			agent: { convertToLlm },
			responses: [turn.respond, reply("second done")],
		});
		const running = session.prompt("first task");
		await turn.started;

		const sent = session.sendUserMessage("a later thought", { deliverAs: "steer" });
		await sent.admitted;

		expect(session.isStreaming).toBe(true);
		expect(session.getQueuedMessages().steering).toEqual(["a later thought"]);
		await sent; // the returned promise still resolves at queueing
		turn.end();
		await running;
		await session.waitForIdle();
	});

	it("settles admitted for an idle message while the turn it starts is still running", async () => {
		const turn = parkedRequest();
		const { session } = createTestSession({ agent: { convertToLlm }, responses: [turn.respond] });

		const sent = session.sendUserMessage("start something");
		await sent.admitted;
		expect(session.isStreaming).toBe(true);
		expect(await settledNow(sent)).toBe(false);

		turn.end();
		await sent;
	});

	it("settles admitted for each of two messages sent at once to an idle session", async () => {
		const turn = parkedRequest();
		const { session } = createTestSession({
			agent: { convertToLlm },
			responses: [turn.respond, reply("second done")],
		});

		const first = session.sendUserMessage("first thought");
		const second = session.sendUserMessage("second thought");
		await Promise.all([first.admitted, second.admitted]);

		expect(session.isStreaming).toBe(true);
		expect(session.getQueuedMessages().steering).toHaveLength(1);
		turn.end();
		await Promise.all([first, second]);
		await session.waitForIdle();
	});

	it("rejects admitted with the refusal when the session refuses the message before admission", async () => {
		const { session, mock } = createTestSession({
			agent: { convertToLlm },
			responses: [reply("never asked")],
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
			reached.resolve();
			await release.promise;
			return images;
		});

		const sent = session.sendUserMessage("aborted before dispatch");
		const admittedOutcome = sent.admitted.catch((error: unknown) => error);
		const sentOutcome = sent.catch((error: unknown) => error);
		await reached.promise;
		await session.abort();
		release.resolve();

		expect(await admittedOutcome).toBeInstanceOf(PromptDroppedError);
		expect(await sentOutcome).toBeInstanceOf(PromptDroppedError);
		expect(mock.calls).toHaveLength(0);
	});

	it("is what an extension gets from pi.sendUserMessage, so it can acknowledge before the turn ends", async () => {
		const turn = parkedRequest();
		let send: ExtensionAPI["sendUserMessage"] | undefined;
		const { session } = await createExtensionSession(
			api => {
				send = api.sendUserMessage.bind(api);
			},
			{ agent: { convertToLlm }, responses: [turn.respond] },
		);
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });

		const sent = send!("relayed from a bridge");
		await sent.admitted;
		expect(session.isStreaming).toBe(true);
		expect(await settledNow(sent)).toBe(false);

		turn.end();
		await sent;
	});

	it("follows the promise of an extension host that cannot say when it admitted the message", async () => {
		const runtime = new ExtensionRuntime();
		let api: ExtensionAPI | undefined;
		await loadExtensionFromFactory(
			pi => {
				api = pi;
			},
			harnessDir().path(),
			new EventBus(),
			runtime,
			"test-extension",
		);
		const host = Promise.withResolvers<void>();
		runtime.sendUserMessage = () => host.promise;

		const sent = api!.sendUserMessage("relayed");
		expect(await settledNow(sent.admitted)).toBe(false);
		host.resolve();
		await sent.admitted;

		const refused = Promise.withResolvers<void>();
		runtime.sendUserMessage = () => refused.promise;
		const rejected = api!.sendUserMessage("relayed again");
		rejected.catch(() => {});
		refused.reject(new Error("refused by the host"));
		await expect(rejected.admitted).rejects.toThrow("refused by the host");
	});
});

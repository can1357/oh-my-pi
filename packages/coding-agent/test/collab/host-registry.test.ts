/**
 * Contract: the CollabHost wires its lifetime to the local host registry
 * (#6099). It publishes exactly once, after the relay connects, serves
 * metadata without links, hands out a link only for its current generation
 * and access, withdraws on every teardown path, suspends without withdrawing
 * while another session is provisionally active, keeps hosting when
 * publication fails, and guests never add an entry. Guest asks survive or
 * settle correctly across transitions, demotions, and reconnects.
 *
 * Publication is redirected into a temp dir by a spy on `publishCollabHost`,
 * so the registry's real Unix-socket IPC runs without touching ~/.omp.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type CollabGuestUiResult, CollabHost, type CollabHostOptions } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	hostContext,
	joinRawGuest,
	joinWelcomed,
	linkWriteToken,
	RELAY_URL,
	runDeferred,
	sessionHeader,
} from "../helpers/tcodingagen21";
import { FakeWebSocket, installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

const WEB_URL = "https://collab.example";

type SessionListener = (event: { type: string; [k: string]: unknown }) => void;

/** Mutable, observable surface of a host context fixture. */
interface HostState {
	sessionId: string;
	isStreaming: boolean;
	transition?: Promise<void>;
	showStatus: string[];
	prompts: string[];
	subscribed: SessionListener | null;
	/** Invoked on every `getSessionId()` read, i.e. each time the host checks the session it mirrors. */
	onSessionIdRead: (() => void) | undefined;
	/** Resolves when the host clears its status-line segment, i.e. tore down. */
	tornDown: PromiseWithResolvers<void>;
}

function makeHostContext(): { ctx: InteractiveModeContext; state: HostState } {
	const state: HostState = {
		sessionId: `sess-${crypto.randomUUID()}`,
		isStreaming: false,
		showStatus: [],
		prompts: [],
		subscribed: null,
		onSessionIdRead: undefined,
		tornDown: Promise.withResolvers(),
	};
	const ctx = hostContext({
		sessionManager: {
			getSessionId: () => {
				state.onSessionIdRead?.();
				return state.sessionId;
			},
			snapshotForReplication: () => ({ header: sessionHeader(state.sessionId), entries: [] }),
		},
		session: {
			get isSessionTransitioning() {
				return state.transition !== undefined;
			},
			waitForSessionTransition: async () => {
				await state.transition;
			},
			get isStreaming() {
				return state.isStreaming;
			},
			subscribe: (listener: SessionListener) => {
				state.subscribed = listener;
				return () => {};
			},
			promptCustomMessage: async (message: { content: unknown }) => {
				state.prompts.push(String(message.content));
			},
		},
		statusLine: {
			setCollabStatus: (status: unknown) => {
				if (status === null) state.tornDown.resolve();
			},
		},
		showStatus: (message: string) => state.showStatus.push(message),
	});
	return { ctx, state };
}

/**
 * The real publisher, captured before any spy: after an abandoned afterEach skips restoreAllMocks, reading it in
 * beforeEach would capture the stale spy, which spyOn hands back again, and `redirected` would call itself forever.
 */
const realPublishCollabHost = registry.publishCollabHost;

let tmp: string;
let publishSpy: Mock<typeof registry.publishCollabHost>;
let redirected: typeof registry.publishCollabHost;
let capturedSockets: FakeWebSocket[] = [];
let host: CollabHost | undefined;

beforeEach(async () => {
	tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-hostreg-"));
	installInMemoryRelay();
	capturedSockets = [];
	globalThis.WebSocket = class extends FakeWebSocket {
		constructor(url: string) {
			super(url);
			capturedSockets.push(this);
		}
	} as unknown as typeof WebSocket;
	redirected = (source, options) => realPublishCollabHost(source, { ...options, dir: tmp });
	publishSpy = spyOn(registry, "publishCollabHost").mockImplementation(redirected);
	host = undefined;
});

/**
 * Upper bound on the host's teardown in afterEach, well under the hook timeout so the remaining cleanup always runs.
 * A real timer on purpose: it only fires when `stop()` hangs (a settled stop clears it), and fake timers would freeze
 * the host's own teardown timers.
 */
const STOP_DEADLINE_MS = 2_000;

/** Stop `room`, throwing instead of hanging the hook when `stop()` never settles. */
async function stopWithinDeadline(room: CollabHost): Promise<void> {
	const deadline = Promise.withResolvers<"timeout">();
	const timer = setTimeout(() => deadline.resolve("timeout"), STOP_DEADLINE_MS);
	try {
		const outcome = await Promise.race([room.stop("test cleanup").catch(() => undefined), deadline.promise]);
		if (outcome === "timeout") throw new Error(`host.stop() did not settle within ${STOP_DEADLINE_MS}ms`);
	} finally {
		clearTimeout(timer);
	}
}

afterEach(async () => {
	// First, before anything that can hang: a timed-out hook never runs its later lines, and a spy left
	// installed carries into the next test.
	vi.restoreAllMocks();
	try {
		await runDeferred();
		if (host) await stopWithinDeadline(host);
	} finally {
		uninstallInMemoryRelay();
		await fs.rm(tmp, { recursive: true, force: true });
	}
});

const listed = () => registry.listCollabHosts({ dir: tmp });

function hostSocket(): FakeWebSocket {
	const socket = capturedSockets.find(s => s.role === "host");
	if (!socket) throw new Error("host transport socket was never created");
	return socket;
}

async function start(ctx: InteractiveModeContext, options?: CollabHostOptions): Promise<CollabHost> {
	host = new CollabHost(ctx, options);
	await host.start(RELAY_URL, WEB_URL);
	return host;
}

/** Hold publication open until the returned gate resolves; `publishing` marks the host entering that await. */
function holdPublication(gate: Promise<unknown>) {
	const publishing = Promise.withResolvers<void>();
	publishSpy.mockImplementation(async (source, options) => {
		publishing.resolve();
		await gate;
		return redirected(source, options);
	});
	return publishing.promise;
}

/** A started host whose relay transport is captured, so a test can feed it frames from any peer id. */
async function startCaptured() {
	const { ctx, state } = makeHostContext();
	const connect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		return connect.call(this);
	});
	try {
		await start(ctx);
	} finally {
		capture.mockRestore();
	}
	if (!transport) throw new Error("host transport missing");
	const writeToken = linkWriteToken(host!.link)!;
	const receive = transport.onFrame!;
	return {
		ctx,
		state,
		writeToken,
		transport,
		receive,
		hello: (peer: number, name: string, writable = true) =>
			receive({ t: "hello", proto: COLLAB_PROTO, name, writeToken: writable ? writeToken : undefined }, peer),
		answer: (peer: number, value: string) => receive({ t: "ui-response", reqId: 1, value }, peer),
		peerLeft: (peer: number) => transport!.onControl?.({ t: "peer-left", peer }),
	};
}

/** Raise a host ask and track its settlement without awaiting it. */
function pendingAsk(signal?: AbortSignal, options?: { retainOnReconnect?: boolean }) {
	const answer = host!.requestGuestUi({ kind: "select", title: "Pending", options: ["Yes", "No"] }, signal, options);
	if (!answer) throw new Error("host did not offer the ask");
	let outcome: CollabGuestUiResult | undefined;
	void answer.then(result => {
		outcome = result;
	});
	return { answer, outcome: () => outcome };
}

/** Adopt a provisional session id behind an unsettled transition; `end` restores `sessionId`, runs `between`, then settles. */
function beginTransition(state: HostState) {
	const original = state.sessionId;
	const transition = Promise.withResolvers<void>();
	state.transition = transition.promise;
	state.sessionId = "provisional";
	return {
		original,
		end(sessionId = original, between?: () => void) {
			state.sessionId = sessionId;
			between?.();
			state.transition = undefined;
			transition.resolve();
		},
	};
}

const isFrame = (t: CollabFrame["t"], peer?: number) => (frame: Parameters<CollabSocket["send"]>[0], target?: number) =>
	(peer === undefined || target === peer) &&
	(typeof frame === "string" ? (JSON.parse(frame) as CollabFrame) : frame).t === t;

function sentTo(send: Mock<CollabSocket["send"]>, t: CollabFrame["t"], peer?: number) {
	return send.mock.calls.filter(([frame, target]) => isFrame(t, peer)(frame, target));
}

describe("collab host guest asks", () => {
	it.each(["navigateTree", "fork"] as const)(
		"notifies the submitting guest when %s discards an admitted prompt",
		async transition => {
			const auth = await AuthStorage.create(":memory:");
			auth.keys.setRuntime("anthropic", "test-key");
			const models = new ModelRegistry(auth);
			const manager = SessionManager.create(tmp, tmp);
			manager.appendMessage({ role: "user", content: "Retained", timestamp: 1 });
			const abandoned = manager.appendMessage({ role: "user", content: "Abandoned", timestamp: 2 });
			const session = new AgentSession({
				agent: new Agent({
					getApiKey: () => "test-key",
					initialState: {
						model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
						systemPrompt: ["Test"],
						tools: [],
						messages: manager.buildSessionContext().messages,
					},
					streamFn: createMockModel({ responses: [{ content: ["Must not run"] }] }).stream,
				}),
				sessionManager: manager,
				settings: Settings.isolated({ "compaction.enabled": false }),
				modelRegistry: models,
			});
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const completed = Promise.withResolvers<boolean>();
			const getApiKey = models.getApiKey.bind(models);
			spyOn(models, "getApiKey").mockImplementation(async (...args) => {
				reached.resolve();
				await release.promise;
				return getApiKey(...args);
			});
			const prompt = session.promptCustomMessage.bind(session);
			spyOn(session, "promptCustomMessage").mockImplementation(async (...args) => {
				const result = await prompt(...args);
				completed.resolve(result);
				return result;
			});
			try {
				await start(hostContext({ session, sessionManager: manager }));
				const rejected = Promise.withResolvers<CollabFrame>();
				const guest = await joinWelcomed(host!.link, {
					onFrame: frame => {
						if (frame.t === "error" || frame.t === "bye") rejected.resolve(frame);
					},
				});
				guest.send({ t: "prompt", text: "Admitted on the abandoned branch" });
				await reached.promise;
				if (transition === "fork") expect(await session.fork()).toBe(true);
				else expect((await session.navigateTree(abandoned)).cancelled).toBe(false);
				release.resolve();
				expect(await completed.promise).toBe(false);
				expect((await rejected.promise).t).toBe(transition === "fork" ? "bye" : "error");
				expect(
					manager.getEntries().some(e => e.type === "custom_message" && e.customType === "collab-prompt"),
				).toBe(false);
			} finally {
				release.resolve();
				await host?.stop("test cleanup");
				await session.dispose();
				auth.close();
			}
		},
	);

	it.each(["rollback", "commit", "stop", "writer-left", "relay-reconnect"] as const)(
		"handles an old-room answer during provisional suspension followed by %s",
		async completion => {
			const { state, transport, hello, answer, peerLeft } = await startCaptured();
			hello(1, "writer");
			hello(2, "reader", false);
			const ask = pendingAsk(undefined, { retainOnReconnect: completion === "relay-reconnect" });
			const transition = beginTransition(state);
			answer(2, "No");
			answer(1, "Yes");
			answer(1, "No");
			await setImmediate();
			expect(ask.outcome()).toBeUndefined();
			if (completion === "stop") {
				await host!.stop("stopped during transition");
			} else {
				transition.end(completion === "commit" ? "provisional" : transition.original, () => {
					if (completion === "writer-left") peerLeft(1);
				});
				let replay: Mock<CollabSocket["send"]> | undefined;
				if (completion === "relay-reconnect") {
					transport.onRoomRecreated?.();
					replay = spyOn(transport, "send");
					hello(1, "new writer with reused peer id");
				}
				await setImmediate();
				if (completion !== "rollback") expect(ask.outcome()).toBeUndefined();
				if (replay) {
					expect(sentTo(replay, "ui-request")).toHaveLength(1);
					answer(1, "No");
				}
				if (completion === "writer-left") {
					hello(2, "replacement writer");
					answer(2, "No");
				}
				if (completion === "commit") await host!.stop("session switched");
			}
			await setImmediate();
			expect(ask.outcome()).toEqual(
				completion === "rollback"
					? { kind: "answered", value: "Yes" }
					: completion === "writer-left" || completion === "relay-reconnect"
						? { kind: "answered", value: "No" }
						: { kind: "unavailable" },
			);
		},
	);

	async function startCapturedHost() {
		return startCaptured();
	}

	it("sends forms only to capable writers and rejects invalid or unauthorized answers", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken, capabilities: ["form"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "reader", capabilities: ["form-v2"] }, 2);
		const form = { kind: "form", title: "Details", html: "<input name='name'>" } as const;
		expect(await host!.requestGuestUi(form)).toEqual({ kind: "legacy" });

		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 3);
		const send = spyOn(transport, "send");
		try {
			const answer = host!.requestGuestUi(form, undefined, {
				validate: value => typeof value === "object" && value !== null && value.fields[0] === "valid",
			});
			if (!answer) throw new Error("form request unavailable");
			expect(send.mock.calls.filter(([frame]) => typeof frame !== "string" && frame.t === "ui-request")).toEqual([
				[{ t: "ui-request", request: { ...form, reqId: 1 } }, 3],
			]);
			let outcome: CollabGuestUiResult | undefined;
			void answer.then(result => {
				outcome = result;
			});
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["valid"] } }, 1);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["valid"] } }, 2);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: "malformed" }, 3);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["invalid"] } }, 3);
			await setImmediate();
			expect(outcome).toBeUndefined();
			expect(
				send.mock.calls.filter(([frame]) => typeof frame !== "string" && frame.t === "ui-request"),
			).toHaveLength(3);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["valid"] } }, 3);
			expect(await answer).toEqual({ kind: "answered", value: { fields: ["valid"] } });
		} finally {
			send.mockRestore();
		}
	});

	for (const transitionFirst of [false, true]) {
		it(`dismisses a refused form retry with another holder${transitionFirst ? " after a transition" : ""}`, async () => {
			const { transport, state, writeToken } = await startCapturedHost();
			for (const peer of [1, 2]) {
				transport.onFrame!(
					{ t: "hello", proto: COLLAB_PROTO, name: `writer${peer}`, writeToken, capabilities: ["form-v2"] },
					peer,
				);
			}
			const answer = host!.requestGuestUi(
				{ kind: "form", title: "Details", html: "<input name='name'>" },
				undefined,
				{ validate: value => typeof value === "object" && value !== null },
			);
			if (!answer) throw new Error("form request unavailable");
			const sendReal = transport.send.bind(transport);
			const send = spyOn(transport, "send").mockImplementation((frame, peer) => {
				if (typeof frame !== "string" && frame.t === "ui-request" && peer === 1) return false;
				return sendReal(frame, peer);
			});
			const original = state.sessionId;
			const transition = Promise.withResolvers<void>();
			try {
				if (transitionFirst) {
					state.transition = transition.promise;
					state.sessionId = "provisional";
				}
				transport.onFrame!({ t: "ui-response", reqId: 1, value: "invalid" }, 1);
				if (transitionFirst) {
					state.sessionId = original;
					state.transition = undefined;
					transition.resolve();
					await setImmediate();
				}
				expect(
					send.mock.calls.some(
						([frame, peer]) =>
							typeof frame !== "string" && frame.t === "ui-request-end" && frame.reqId === 1 && peer === 1,
					),
				).toBe(true);
				expect(
					send.mock.calls.some(
						([frame, peer]) =>
							typeof frame !== "string" && frame.t === "ui-request-end" && frame.reqId === 1 && peer !== 1,
					),
				).toBe(false);
				transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Ada"] } }, 2);
				expect(await answer).toEqual({ kind: "answered", value: { fields: ["Ada"] } });
			} finally {
				state.transition = undefined;
				transition.resolve();
				send.mockRestore();
			}
		});
	}

	it("retains a form retry across transition and capable departure while a legacy writer remains", async () => {
		const { transport, state, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "modern", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "legacy", writeToken }, 2);
		const abort = new AbortController();
		const answer = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, abort.signal, {
			audience: "form",
			retainOnReconnect: true,
			validate: value => typeof value === "object" && value !== null,
		});
		if (!answer) throw new Error("form request unavailable");
		let outcome: CollabGuestUiResult | undefined;
		void answer.then(result => {
			outcome = result;
		});
		const original = state.sessionId;
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		state.sessionId = "provisional";
		const realBatch = transport.sendBatch.bind(transport);
		const batches: CollabFrame[][] = [];
		const batch = spyOn(transport, "sendBatch").mockImplementation((frames, peer, bytes) => {
			const collected = [...frames];
			batches.push(collected.map(frame => (typeof frame === "string" ? JSON.parse(frame) : frame)));
			return realBatch(collected, peer, bytes);
		});
		try {
			transport.onFrame!({ t: "ui-response", reqId: 1, value: "invalid" }, 1);
			transport.onControl?.({ t: "peer-left", peer: 1 });
			state.sessionId = original;
			state.transition = undefined;
			transition.resolve();
			await setImmediate();
			expect(outcome).toBeUndefined();
			transport.onFrame!(
				{ t: "hello", proto: COLLAB_PROTO, name: "replacement", writeToken, capabilities: ["form-v2"] },
				3,
			);
			expect(
				batches.some(frames =>
					frames.some(
						frame => frame.t === "ui-request" && frame.request.reqId === 1 && frame.request.kind === "form",
					),
				),
			).toBe(true);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Ada"] } }, 3);
			expect(await answer).toEqual({ kind: "answered", value: { fields: ["Ada"] } });
		} finally {
			state.transition = undefined;
			transition.resolve();
			abort.abort();
			batch.mockRestore();
		}
	});

	it("broadcasts the end when both a form retry and targeted dismissal are refused", async () => {
		const { transport, writeToken } = await startCapturedHost();
		for (const peer of [1, 2]) {
			transport.onFrame!(
				{ t: "hello", proto: COLLAB_PROTO, name: `writer${peer}`, writeToken, capabilities: ["form-v2"] },
				peer,
			);
		}
		const answer = host!.requestGuestUi({ kind: "form", title: "Details", html: "<input name='name'>" }, undefined, {
			validate: () => false,
		});
		if (!answer) throw new Error("form request unavailable");
		const sendReal = transport.send.bind(transport);
		const send = spyOn(transport, "send").mockImplementation((frame, peer) => {
			if (peer === 1 && typeof frame !== "string" && (frame.t === "ui-request" || frame.t === "ui-request-end"))
				return false;
			return sendReal(frame, peer);
		});
		const admitting = spyOn(transport, "isAdmitting").mockReturnValue(true);
		try {
			transport.onFrame!({ t: "ui-response", reqId: 1, value: "invalid" }, 1);
			expect(await answer).toEqual({ kind: "unavailable" });
			expect(
				send.mock.calls.some(
					([frame, peer]) =>
						typeof frame !== "string" && frame.t === "ui-request-end" && frame.reqId === 1 && peer === undefined,
				),
			).toBe(true);
		} finally {
			admitting.mockRestore();
			send.mockRestore();
		}
	});

	it("replays each audience after reconnect and keeps the other audience pending on departure", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "modern", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "legacy", writeToken }, 2);
		const abort = new AbortController();
		const whole = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, abort.signal, {
			audience: "form",
			retainOnReconnect: true,
		});
		const field = host!.requestGuestUi({ kind: "editor", title: "Name" }, abort.signal, {
			audience: "legacy",
			retainOnReconnect: true,
		});
		if (!whole || !field) throw new Error("requests unavailable");
		transport.onControl?.({ t: "peer-left", peer: 1 });
		transport.onRoomRecreated?.();
		const batches: { peer: number; frames: CollabFrame[] }[] = [];
		const realBatch = transport.sendBatch.bind(transport);
		const batch = spyOn(transport, "sendBatch").mockImplementation((frames, peer, bytes) => {
			const collected = [...frames];
			batches.push({
				peer,
				frames: collected.map(frame => (typeof frame === "string" ? JSON.parse(frame) : frame)),
			});
			return realBatch(collected, peer, bytes);
		});
		try {
			transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "legacy", writeToken }, 3);
			transport.onFrame!(
				{ t: "hello", proto: COLLAB_PROTO, name: "modern", writeToken, capabilities: ["form-v2"] },
				4,
			);
			expect(
				batches.map(({ peer, frames }) => [
					peer,
					frames.filter(frame => frame.t === "ui-request").map(frame => frame.request.kind),
				]),
			).toEqual([
				[3, ["editor"]],
				[4, ["form"]],
			]);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Ada"] } }, 4);
			expect(await whole).toEqual({ kind: "answered", value: { fields: ["Ada"] } });
			abort.abort();
			expect(await field).toEqual({ kind: "unavailable" });
		} finally {
			abort.abort();
			batch.mockRestore();
		}
	});

	it("replays retained forms only after a capable writer rejoins", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		const answer = host!.requestGuestUi({ kind: "form", title: "Details", html: "<input name='name'>" }, undefined, {
			retainOnReconnect: true,
		});
		if (!answer) throw new Error("form request unavailable");
		transport.onRoomRecreated?.();
		const batches: { peer: number; frames: CollabFrame[] }[] = [];
		const realBatch = transport.sendBatch.bind(transport);
		const batch = spyOn(transport, "sendBatch").mockImplementation((frames, peer, bytes) => {
			const collected = [...frames];
			batches.push({
				peer,
				frames: collected.map(frame => (typeof frame === "string" ? JSON.parse(frame) : frame)),
			});
			return realBatch(collected, peer, bytes);
		});
		try {
			transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "reader", capabilities: ["form-v2"] }, 2);
			transport.onFrame!(
				{ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] },
				3,
			);
			expect(
				batches.filter(batch => batch.frames.some(frame => frame.t === "ui-request")).map(batch => batch.peer),
			).toEqual([3]);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Alice"] } }, 3);
			expect(await answer).toEqual({ kind: "answered", value: { fields: ["Alice"] } });
		} finally {
			batch.mockRestore();
		}
	});

	it("retains a form until the first writer chooses form delivery or legacy fallback", async () => {
		const { transport, writeToken } = await startCapturedHost();
		const form = { kind: "form", title: "Details", html: "" } as const;
		const first = host!.requestGuestUi(form);
		if (!first) throw new Error("form request unavailable");
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "reader", capabilities: ["form-v2"] }, 2);
		let outcome: CollabGuestUiResult | undefined;
		void first.then(result => {
			outcome = result;
		});
		await setImmediate();
		expect(outcome).toBeUndefined();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 1);
		expect(await first).toEqual({ kind: "legacy" });
	});

	it("falls back to a legacy writer when a capable writer's welcome batch was refused", async () => {
		const { transport, writeToken } = await startCapturedHost();
		const abort = new AbortController();
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, abort.signal, {
			canDeliverForm: () => true,
		});
		if (!pending) throw new Error("form request unavailable");
		const batch = spyOn(transport, "sendBatch").mockReturnValue(false);
		try {
			transport.onFrame!(
				{ t: "hello", proto: COLLAB_PROTO, name: "refused", writeToken, capabilities: ["form-v2"] },
				1,
			);
			batch.mockRestore();
			transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 2);
			expect(await pending).toEqual({ kind: "legacy" });
		} finally {
			batch.mockRestore();
			abort.abort();
		}
	});

	it("delivers a retained form when a capable writer joins", async () => {
		const { transport, writeToken } = await startCapturedHost();
		let calls = 0;
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, undefined, {
			canDeliverForm: () => {
				calls++;
				return true;
			},
		});
		if (!pending) throw new Error("form request unavailable");
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		expect(calls).toBe(1);
		transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Alice"] } }, 1);
		expect(await pending).toEqual({ kind: "answered", value: { fields: ["Alice"] } });
	});

	it("checks form delivery on a capable join and refuses without sending", async () => {
		const { transport, writeToken } = await startCapturedHost();
		let calls = 0;
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, undefined, {
			canDeliverForm: () => {
				calls++;
				return false;
			},
		});
		if (!pending) throw new Error("form request unavailable");
		expect(calls).toBe(0);
		const batches: CollabFrame[][] = [];
		const realBatch = transport.sendBatch.bind(transport);
		const batch = spyOn(transport, "sendBatch").mockImplementation((frames, peer, bytes) => {
			const collected = [...frames];
			batches.push(collected.map(frame => (typeof frame === "string" ? JSON.parse(frame) : frame)));
			return realBatch(collected, peer, bytes);
		});
		try {
			transport.onFrame!(
				{ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] },
				1,
			);
			expect(calls).toBe(1);
			expect(await pending).toEqual({ kind: "unavailable" });
			expect(batches.flat().some(frame => frame.t === "ui-request")).toBe(false);
		} finally {
			batch.mockRestore();
		}
	});

	it("falls back when the last capable holder leaves a mixed room", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 2);
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" });
		if (!pending) throw new Error("form request unavailable");
		transport.onControl?.({ t: "peer-left", peer: 1 });
		expect(await pending).toEqual({ kind: "legacy" });
	});

	it("falls back when a legacy writer rejoins after room recreation", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, undefined, {
			retainOnReconnect: true,
		});
		if (!pending) throw new Error("form request unavailable");
		transport.onRoomRecreated?.();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 2);
		expect(await pending).toEqual({ kind: "legacy" });
	});

	it("waits for an in-flight answer before falling back", async () => {
		const { transport, state, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 2);
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" });
		if (!pending) throw new Error("form request unavailable");
		const original = state.sessionId;
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		state.sessionId = "provisional";
		transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Alice"] } }, 1);
		transport.onControl?.({ t: "peer-left", peer: 1 });
		let outcome: CollabGuestUiResult | undefined;
		void pending.then(result => {
			outcome = result;
		});
		await setImmediate();
		expect(outcome).toBeUndefined();
		state.sessionId = original;
		state.transition = undefined;
		transition.resolve();
		expect(await pending).toEqual({ kind: "legacy" });
	});

	it("waits for an invalid response retry when a legacy writer joins", async () => {
		const { transport, state, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" }, undefined, {
			validate: () => false,
		});
		if (!pending) throw new Error("form request unavailable");
		const original = state.sessionId;
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		state.sessionId = "provisional";
		transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["invalid"] } }, 1);
		transport.onControl?.({ t: "peer-left", peer: 1 });
		state.sessionId = original;
		state.transition = undefined;
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 2);
		let outcome: CollabGuestUiResult | undefined;
		void pending.then(result => {
			outcome = result;
		});
		await setImmediate();
		expect(outcome).toBeUndefined();
		transition.resolve();
		expect(await pending).toEqual({ kind: "legacy" });
	});

	it("keeps a form with a remaining capable holder and retains it without writers", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "first", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "second", writeToken, capabilities: ["form-v2"] }, 2);
		const pending = host!.requestGuestUi({ kind: "form", title: "Details", html: "" });
		if (!pending) throw new Error("form request unavailable");
		let outcome: CollabGuestUiResult | undefined;
		void pending.then(result => {
			outcome = result;
		});
		transport.onControl?.({ t: "peer-left", peer: 1 });
		await setImmediate();
		expect(outcome).toBeUndefined();
		transport.onControl?.({ t: "peer-left", peer: 2 });
		await setImmediate();
		expect(outcome).toBeUndefined();
		transport.onFrame!(
			{ t: "hello", proto: COLLAB_PROTO, name: "replacement", writeToken, capabilities: ["form-v2"] },
			3,
		);
		transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["Alice"] } }, 3);
		expect(await pending).toEqual({ kind: "answered", value: { fields: ["Alice"] } });
	});

	it("accepts form cancellation and aborts retained forms", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "writer", writeToken, capabilities: ["form-v2"] }, 1);
		const form = { kind: "form", title: "Details", html: "" } as const;
		const cancelled = host!.requestGuestUi(form, undefined, { validate: () => false });
		if (!cancelled) throw new Error("form request unavailable");
		transport.onFrame!({ t: "ui-response", reqId: 1 }, 1);
		expect(await cancelled).toEqual({ kind: "answered", value: undefined });
		const abort = new AbortController();
		const pending = host!.requestGuestUi(form, abort.signal, { retainOnReconnect: true });
		if (!pending) throw new Error("form request unavailable");
		abort.abort();
		expect(await pending).toEqual({ kind: "unavailable" });
	});

	it("keeps select requests available to writers without capabilities", async () => {
		const { transport, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "old", writeToken }, 1);
		const answer = host!.requestGuestUi({ kind: "select", title: "Pick", options: ["Yes"] });
		if (!answer) throw new Error("select request unavailable");
		transport.onFrame!({ t: "ui-response", reqId: 1, value: "Yes" }, 1);
		expect(await answer).toEqual({ kind: "answered", value: "Yes" });
	});


	it("broadcasts a dialog end when a holder's targeted end was refused", async () => {
		const { transport, hello, answer } = await startCaptured();
		hello(1, "answerer");
		hello(2, "holder");
		const ask = pendingAsk();
		const real = transport.send.bind(transport);
		const send = spyOn(transport, "send").mockImplementation((frame, peer) =>
			isFrame("ui-request-end", 2)(frame, peer) ? false : real(frame, peer),
		);
		answer(1, "Yes");
		expect(await ask.answer).toEqual({ kind: "answered", value: "Yes" });
		expect(sentTo(send, "ui-request-end")).toEqual([
			[{ t: "ui-request-end", reqId: 1 }, 1],
			[{ t: "ui-request-end", reqId: 1 }, 2],
			[{ t: "ui-request-end", reqId: 1 }],
		]);
	});

	/** Peer 2's copy of the ask is refused by the send queue; it is the writer that never got it. */
	function refuseAskTo(transport: CollabSocket, peer: number) {
		const real = transport.send.bind(transport);
		return spyOn(transport, "send").mockImplementation((frame, target) =>
			isFrame("ui-request", peer)(frame, target) ? false : real(frame, target),
		);
	}

	it("settles an ask once its only holder is demoted and the remaining writer refused it", async () => {
		const { transport, hello } = await startCaptured();
		hello(1, "holder");
		hello(2, "refused");
		refuseAskTo(transport, 2);
		const abort = new AbortController();
		const ask = pendingAsk(abort.signal);
		await setImmediate();
		expect(ask.outcome()).toBeUndefined();
		// The only holder loses write access; the writer still present never got the ask.
		hello(1, "holder", false);
		await setImmediate();
		expect(ask.outcome()).toEqual({ kind: "unavailable" });
		abort.abort();
	});

	it("accepts a valid form answer after another guest sends invalid data during a transition", async () => {
		const { transport, state, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "first", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "second", writeToken, capabilities: ["form-v2"] }, 2);
		const abort = new AbortController();
		const answer = host!.requestGuestUi(
			{ kind: "form", title: "Details", html: "<input name='name'>" },
			abort.signal,
			{ validate: value => typeof value === "object" && value !== null && value.fields[0] === "valid" },
		);
		if (!answer) throw new Error("host did not offer the form");
		const original = state.sessionId;
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		state.sessionId = "provisional";
		const replay = spyOn(transport, "send");
		try {
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["invalid"] } }, 1);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["valid"] } }, 2);
			state.sessionId = original;
			state.transition = undefined;
			transition.resolve();
			expect(await answer).toEqual({ kind: "answered", value: { fields: ["valid"] } });
			expect(
				replay.mock.calls.filter(([frame]) => typeof frame !== "string" && frame.t === "ui-request"),
			).toHaveLength(0);
		} finally {
			replay.mockRestore();
			state.transition = undefined;
			transition.resolve();
			abort.abort();
		}
	});

	it("retries an invalid form answer after the other holder leaves during a transition", async () => {
		const { transport, state, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "first", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "second", writeToken, capabilities: ["form-v2"] }, 2);
		const abort = new AbortController();
		const answer = host!.requestGuestUi(
			{ kind: "form", title: "Details", html: "<input name='name'>" },
			abort.signal,
			{ validate: value => typeof value === "object" && value !== null && value.fields[0] === "valid" },
		);
		if (!answer) throw new Error("host did not offer the form");
		const original = state.sessionId;
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		state.sessionId = "provisional";
		const replay = spyOn(transport, "send");
		let outcome: CollabGuestUiResult | undefined;
		void answer.then(value => {
			outcome = value;
		});
		try {
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["invalid"] } }, 1);
			transport.onControl?.({ t: "peer-left", peer: 2 });
			await setImmediate();
			expect(outcome).toBeUndefined();
			state.sessionId = original;
			state.transition = undefined;
			transition.resolve();
			await setImmediate();
			expect(
				replay.mock.calls.filter(
					([frame, peer]) => typeof frame !== "string" && frame.t === "ui-request" && peer === 1,
				),
			).toHaveLength(1);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["valid"] } }, 1);
			expect(await answer).toEqual({ kind: "answered", value: { fields: ["valid"] } });
		} finally {
			replay.mockRestore();
			state.transition = undefined;
			transition.resolve();
			abort.abort();
		}
	});

	it("re-poses a valid non-winning form response if the winning guest leaves", async () => {
		const { transport, state, writeToken } = await startCapturedHost();
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "first", writeToken, capabilities: ["form-v2"] }, 1);
		transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "second", writeToken, capabilities: ["form-v2"] }, 2);
		const abort = new AbortController();
		const answer = host!.requestGuestUi(
			{ kind: "form", title: "Details", html: "<input name='name'>" },
			abort.signal,
			{ validate: value => typeof value === "object" && value !== null && typeof value.fields[0] === "string" },
		);
		if (!answer) throw new Error("host did not offer the form");
		const original = state.sessionId;
		const transition = Promise.withResolvers<void>();
		state.transition = transition.promise;
		state.sessionId = "provisional";
		const replay = spyOn(transport, "send");
		try {
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["first"] } }, 1);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["second"] } }, 2);
			transport.onControl?.({ t: "peer-left", peer: 1 });
			state.sessionId = original;
			state.transition = undefined;
			transition.resolve();
			await setImmediate();
			expect(
				replay.mock.calls.filter(
					([frame, peer]) => typeof frame !== "string" && frame.t === "ui-request" && peer === 2,
				),
			).toHaveLength(1);
			transport.onFrame!({ t: "ui-response", reqId: 1, value: { fields: ["second"] } }, 2);
			expect(await answer).toEqual({ kind: "answered", value: { fields: ["second"] } });
		} finally {
			replay.mockRestore();
			state.transition = undefined;
			transition.resolve();
			abort.abort();
		}
	});

	it.each(["never received it", "answered it during the transition"])(
		"re-poses an ask after a transition to a writer that %s, accepting its answer",
		async how => {
			const { state, transport, hello, answer, peerLeft } = await startCaptured();
			hello(1, "first");
			hello(2, "second");
			const refuse = how === "never received it" ? refuseAskTo(transport, 2) : undefined;
			const abort = new AbortController();
			const ask = pendingAsk(abort.signal);
			refuse?.mockRestore();
			const transition = beginTransition(state);
			const replay = spyOn(transport, "send");
			answer(1, "Yes");
			// Both guests close their dialogs on submitting; only the first answer is kept.
			if (!refuse) answer(2, "No");
			await setImmediate();
			transition.end(undefined, () => peerLeft(1));
			await setImmediate();
			expect(ask.outcome()).toBeUndefined();
			expect(sentTo(replay, "ui-request", 2)).toHaveLength(1);
			answer(2, "No");
			await setImmediate();
			expect(ask.outcome()).toEqual({ kind: "answered", value: "No" });
			abort.abort();
		},
	);

	it("retries a shed guest's resync notice the queue refused", async () => {
		const { transport, hello } = await startCaptured();
		hello(1, "slow");
		let refuse = true;
		const real = transport.send.bind(transport);
		const send = spyOn(transport, "send").mockImplementation((frame, peer) =>
			refuse && isFrame("error", 1)(frame, peer) ? false : real(frame, peer),
		);
		transport.onPeerOverload!(1);
		expect(sentTo(send, "error", 1)).toHaveLength(1);
		refuse = false;
		// The retry runs on the host's own 1 s timer.
		await Bun.sleep(1_200);
		expect(sentTo(send, "error", 1)).toHaveLength(2);
		await Bun.sleep(1_200);
		expect(sentTo(send, "error", 1)).toHaveLength(2);
	});

	it("ends an old-room dialog even while its session is provisionally suspended", async () => {
		const { state, transport, hello } = await startCaptured();
		hello(1, "writer");
		const send = spyOn(transport, "send");
		const abort = new AbortController();
		const ask = pendingAsk(abort.signal);
		expect(sentTo(send, "ui-request")).toHaveLength(1);
		const original = state.sessionId;
		state.sessionId = "provisional";
		send.mockClear();
		abort.abort();
		expect(await ask.answer).toEqual({ kind: "unavailable" });
		expect(send.mock.calls).toEqual([[{ t: "ui-request-end", reqId: 1 }, 1]]);
		state.sessionId = original;
		expect((await listed())[0]?.inputRequired).toBe(false);
	});

	it.each(["suspend", "stop", "fatal close"] as const)(
		"closes guest traffic and deferred replies on %s",
		async transition => {
			const { ctx, state, transport, receive, hello, peerLeft } = await startCaptured();
			hello(1, "writer");
			const pendingPrompt = Promise.withResolvers<boolean>();
			const prompt = spyOn(ctx.session, "promptCustomMessage").mockImplementation(() => pendingPrompt.promise);
			const abort = spyOn(ctx.session, "abort").mockResolvedValue(undefined);
			const notice = spyOn(ctx.session, "emitNotice");
			receive({ t: "prompt", text: "accepted before transition" }, 1);
			expect(prompt).toHaveBeenCalledTimes(1);
			const cancel = new AbortController();
			const ask = pendingAsk(cancel.signal);
			const drain = Promise.withResolvers<void>();
			spyOn(transport, "flush").mockImplementation(() => drain.promise);
			let stopping: Promise<void> | undefined;
			if (transition === "suspend") state.sessionId = "another-session";
			else if (transition === "stop") stopping = host!.stop("test stop");
			else transport.onClose?.("room closed", false);
			const send = spyOn(transport, "send");
			notice.mockClear();

			hello(2, "late writer", false);
			receive({ t: "prompt", text: "must not run" }, 1);
			receive({ t: "abort" }, 1);
			receive({ t: "agent-cmd", cmd: "chat", agentId: "missing-agent", text: "" }, 1);
			receive({ t: "ui-response", reqId: 1, value: "Yes" }, 1);
			receive({ t: "fetch-transcript", reqId: 1, agentId: "missing-agent", fromByte: 0 }, 1);
			state.subscribed?.({ type: "notice", level: "info", message: "must not mirror", source: "test" });
			peerLeft(1);
			cancel.abort();
			pendingPrompt.reject(new Error("late failure"));
			await pendingPrompt.promise.catch(() => {});
			expect(await ask.answer).toEqual({ kind: "unavailable" });
			expect(prompt).toHaveBeenCalledTimes(1);
			expect(abort).not.toHaveBeenCalled();
			expect(notice).not.toHaveBeenCalled();
			expect(send).not.toHaveBeenCalled();
			expect(await listed()).toEqual([]);
			drain.resolve();
			await stopping;
		},
	);
});

describe("collab host registry lifecycle (#6099)", () => {
	it("publishes metadata once after the relay connects, hands out links per access, and never publishes for guests", async () => {
		const { ctx, state } = makeHostContext();
		host = new CollabHost(ctx, { instanceId: "host-under-test", generation: 3, access: "control" });
		expect(await listed()).toEqual([]);
		await host.start(RELAY_URL, WEB_URL);

		const [snapshot, ...rest] = await listed();
		expect(rest).toEqual([]);
		expect(snapshot).toMatchObject({
			instanceId: "host-under-test",
			generation: 3,
			pid: process.pid,
			sessionId: state.sessionId,
			access: "control",
			relayConnected: true,
			inputRequired: false,
			busy: false,
		});
		// A listing never carries a link in any field.
		expect(JSON.stringify(snapshot)).not.toContain(WEB_URL);
		expect(await registry.resolveCollabHostLink("host-under-test", "control", { dir: tmp })).toEqual({
			instanceId: "host-under-test",
			generation: 3,
			access: "control",
			url: host.webLink,
		});
		expect((await registry.resolveCollabHostLink("host-under-test", "view", { dir: tmp })).url).toBe(
			host.webViewLink,
		);

		// A guest is a real relay peer, but joining publishes nothing extra.
		await joinWelcomed(host.link);
		expect(host.participants.length).toBeGreaterThanOrEqual(2);
		expect(publishSpy).toHaveBeenCalledTimes(1);
		expect((await fs.readdir(tmp)).filter(name => name.endsWith(".json"))).toHaveLength(1);
	});

	it("reports inputRequired while a guest UI request is retained and busy while the session streams", async () => {
		const { ctx, state } = makeHostContext();
		await start(ctx);
		const abort = new AbortController();
		const ask = pendingAsk(abort.signal);
		expect((await listed())[0]!.inputRequired).toBe(true);
		abort.abort();
		expect(await ask.answer).toEqual({ kind: "unavailable" });
		expect((await listed())[0]!.inputRequired).toBe(false);

		state.isStreaming = true;
		expect((await listed())[0]!.busy).toBe(true);
		// The turn ends while the room stays published: only `busy` reports it stopped working.
		state.isStreaming = false;
		expect((await listed())[0]!.busy).toBe(false);
	});

	it("lists the most urgent mirrored input, falling back as each request closes", async () => {
		const host = await start(makeHostContext().ctx);
		const dialog = new AbortController();
		const approval = new AbortController();
		const ask = new AbortController();
		host.requestGuestUi({ kind: "editor", title: "Instructions" }, dialog.signal);
		expect((await listed())[0]).toMatchObject({ inputRequired: true, inputKind: "dialog" });
		host.requestGuestUi({ kind: "select", approval: true, title: "Allow?", options: ["Yes"] }, approval.signal);
		host.requestGuestUi({ kind: "editor", title: "Which project?" }, ask.signal, { ask: true });
		expect((await listed())[0]?.inputKind).toBe("approval");
		approval.abort();
		expect((await listed())[0]?.inputKind).toBe("ask");
		ask.abort();
		expect((await listed())[0]?.inputKind).toBe("dialog");
		dialog.abort();
		expect((await listed())[0]).toMatchObject({ inputRequired: false, inputKind: null });
	});

	it("suspends mirroring and discovery while another session is active and resumes when the switch rolls back", async () => {
		const { ctx, state } = makeHostContext();
		await start(ctx);
		const original = state.sessionId;
		const seen: string[] = [];
		const restored = Promise.withResolvers<void>();
		await joinWelcomed(host!.viewLink, {
			onFrame: frame => {
				if (frame.t !== "event" || frame.event.type !== "notice") return;
				seen.push(frame.event.message);
				if (frame.event.message === "restored") restored.resolve();
			},
		});

		// `switchSession()` adopted the target id but has not committed: the other session's activity
		// stays out of this room and the room is unlisted, yet its entry stays and the room is not ended.
		state.sessionId = "sess-provisional";
		state.subscribed!({ type: "notice", level: "info", message: "from the other session", source: "test" });
		expect(host!.requestGuestUi({ kind: "select", title: "Other session's hook", options: ["Yes"] })).toBeNull();
		expect(await listed()).toEqual([]);
		expect((await fs.readdir(tmp)).filter(name => name.endsWith(".json"))).toHaveLength(1);
		expect(host!.stopped).toBe(false);

		// The switch failed and the id was restored without any callback: the room is current again.
		state.sessionId = original;
		state.subscribed!({ type: "notice", level: "info", message: "restored", source: "test" });
		await restored.promise;
		expect(seen).toEqual(["restored"]);
		expect(host!.requestGuestUi({ kind: "select", title: "After rollback", options: ["Yes"] })).not.toBeNull();
		expect((await listed()).map(h => h.sessionId)).toEqual([original]);
	});

	it("never welcomes a guest while another session is active, and welcomes one after the switch rolls back", async () => {
		const { ctx, state } = makeHostContext();
		await start(ctx);
		const original = state.sessionId;
		// A welcome now would snapshot the *other* session; the host's id check is the refusal moment.
		state.sessionId = "sess-provisional";
		const refused = Promise.withResolvers<void>();
		state.onSessionIdRead = refused.resolve;
		let earlyWelcomed = false;
		await joinRawGuest(host!.viewLink, {
			onFrame: frame => {
				if (frame.t === "welcome") earlyWelcomed = true;
			},
		});
		await refused.promise;
		state.onSessionIdRead = undefined;

		state.sessionId = original;
		await joinWelcomed(host!.viewLink);
		expect(earlyWelcomed).toBe(false);
	});

	/**
	 * Host with one read-only guest whose event/bye frames are recorded. The send queue seals and
	 * writes strictly in order, so a frame parked at the head holds every later frame unsealed.
	 */
	async function startRevocationScenario() {
		const { state, transport } = await startCaptured();
		const replicated = Promise.withResolvers<void>();
		const goodbye = Promise.withResolvers<void>();
		const received: CollabFrame[] = [];
		await joinRawGuest(host!.viewLink, {
			onFrame: frame => {
				if (frame.t === "snapshot-chunk" && frame.final) replicated.resolve();
				if (frame.t === "event" || frame.t === "bye") received.push(frame);
				if (frame.t === "bye") goodbye.resolve();
			},
		});
		// The welcome train must be fully written before the scenario parks the transport.
		await replicated.promise;
		const emit = (content: string) =>
			state.subscribed?.({ type: "message_start", message: { role: "user", content } });
		return { transport, goodbye, received, emit };
	}

	it("revokes a sealed frame stalled by backpressure and the unsealed frames behind it before the goodbye", async () => {
		const { transport, goodbye, received, emit } = await startRevocationScenario();
		hostSocket().bufferedAmount = 64 * 1024;
		emit("already encrypted");
		await transport.flush();
		emit("not yet encrypted");
		await host!.stop("revoked");
		await goodbye.promise;
		expect(received).toEqual([{ t: "bye", reason: "revoked" }]);
	});

	it("revokes a frame mid-seal and the frames queued behind it before the goodbye", async () => {
		const { goodbye, received, emit } = await startRevocationScenario();
		const sealing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
		let held = false;
		spyOn(crypto.subtle, "encrypt").mockImplementation(async (algorithm, key, data) => {
			if (!held) {
				held = true;
				sealing.resolve();
				await release.promise;
			}
			return encrypt(algorithm, key, data);
		});
		emit("sealing");
		emit("not yet encrypted");
		await sealing.promise;
		const stopping = host!.stop("revoked");
		release.resolve();
		await stopping;
		await goodbye.promise;
		expect(received).toEqual([{ t: "bye", reason: "revoked" }]);
	});

	it("refuses guest actions and discovery from the moment stop() begins, while the goodbye is still draining", async () => {
		const { ctx, state } = makeHostContext();
		await start(ctx, { instanceId: "stopping-host" });
		const writer = await joinWelcomed(host!.link);
		// Hold the goodbye drain open: stop() has begun but the relay socket is still up.
		const drain = Promise.withResolvers<void>();
		let socket: CollabSocket | undefined;
		const flush = spyOn(CollabSocket.prototype, "flush").mockImplementation(function (this: CollabSocket) {
			socket = this;
			return drain.promise;
		});
		const stopping = host!.stop("host stopped");
		if (!socket) throw new Error("stop() did not reach the goodbye flush");
		const handled = Promise.withResolvers<void>();
		const deliver = socket.onFrame;
		socket.onFrame = (frame, fromPeer) => {
			deliver?.(frame, fromPeer);
			if (frame.t === "prompt") handled.resolve();
		};

		writer.send({ t: "prompt", text: "after stop began" });
		await handled.promise;
		// Discovery omits the room (teardown withdraws it) and hands out no link.
		expect(await listed()).toEqual([]);
		await expect(registry.resolveCollabHostLink("stopping-host", "control", { dir: tmp })).rejects.toMatchObject({
			code: "not_found",
		});
		flush.mockRestore();
		drain.resolve();
		await stopping;
		expect(state.prompts).toEqual([]);
		expect(host!.stopped).toBe(true);
		expect(await listed()).toEqual([]);
	});

	it("withdraws on a terminal (non-reconnecting) relay close, leaving the public slot at once", async () => {
		const { ctx } = makeHostContext();
		ctx.collabHost = await start(ctx);
		expect(await listed()).toHaveLength(1);
		// 4001 is fatal: the slot empties before withdrawal is awaited, so `/collab` cannot re-print the link.
		hostSocket().onclose?.({ code: 4001, reason: "room closed" });
		expect(ctx.collabHost).toBeUndefined();
		expect(await listed()).toEqual([]);
	});

	it("withdraws a publication that completes after a fatal relay close during startup", async () => {
		const { ctx } = makeHostContext();
		const gate = Promise.withResolvers<void>();
		const publishing = holdPublication(gate.promise);
		host = new CollabHost(ctx);
		const started = host.start(RELAY_URL, WEB_URL);
		await publishing;
		hostSocket().onclose?.({ code: 4001, reason: "room closed" });
		gate.resolve();
		await expect(started).rejects.toThrow(/closed during startup/);
		expect(await listed()).toEqual([]);
	});

	it("mirrors activity to a guest who joined while registry publication was still pending", async () => {
		const { ctx, state } = makeHostContext();
		const gate = Promise.withResolvers<void>();
		const publishing = holdPublication(gate.promise);
		host = new CollabHost(ctx);
		const started = host.start(RELAY_URL, WEB_URL);
		await publishing;

		const seen: string[] = [];
		const after = Promise.withResolvers<void>();
		await joinWelcomed(host.viewLink, {
			onFrame: frame => {
				if (frame.t !== "event" || frame.event.type !== "notice") return;
				seen.push(frame.event.message);
				if (frame.event.message === "after publication") after.resolve();
			},
		});
		state.subscribed?.({ type: "notice", level: "info", message: "during publication", source: "test" });
		gate.resolve();
		await started;
		state.subscribed?.({ type: "notice", level: "info", message: "after publication", source: "test" });
		await after.promise;
		expect(seen).toEqual(["during publication", "after publication"]);
	});

	it("stop() resolves only after a publication still in flight has been withdrawn", async () => {
		const { ctx, state } = makeHostContext();
		// The gate opens from the host's own teardown, so publication completes after the room ended.
		const events: string[] = [];
		const publishing = Promise.withResolvers<void>();
		publishSpy.mockImplementation(async (source, options) => {
			publishing.resolve();
			await state.tornDown.promise;
			const publication = await redirected(source, options);
			const close = publication.close.bind(publication);
			publication.close = () => {
				// close() is idempotent and both teardown and the aborted start call it.
				if (!events.includes("withdrawn")) events.push("withdrawn");
				return close();
			};
			return publication;
		});
		host = new CollabHost(ctx, { instanceId: "reused-endpoint" });
		const started = host.start(RELAY_URL, WEB_URL);
		await publishing.promise;
		await host.stop("session switched").then(() => events.push("stopped"));
		await started.catch(() => {});

		// A successor on the same endpoint path is only safe if withdrawal preceded stop()'s resolution.
		expect(events).toEqual(["withdrawn", "stopped"]);
		expect(await listed()).toEqual([]);
		publishSpy.mockImplementation(redirected);
		const successor = new CollabHost(ctx, { instanceId: "reused-endpoint", generation: 2 });
		await successor.start(RELAY_URL, WEB_URL);
		expect((await listed()).map(h => h.generation)).toEqual([2]);
		await successor.stop("done");
	});

	it("keeps hosting when publication fails, surfacing a discovery warning", async () => {
		const { ctx, state } = makeHostContext();
		publishSpy.mockRejectedValue(new Error("registry write failed"));
		await start(ctx);
		expect(host!.link.length).toBeGreaterThan(0);
		expect(state.showStatus.some(m => /discovery unavailable/i.test(m))).toBe(true);
		await host!.stop("done");
		expect(await listed()).toEqual([]);
	});
});

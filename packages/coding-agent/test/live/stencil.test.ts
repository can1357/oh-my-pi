import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import {
	buildDelegationContextAppend,
	buildSessionContextAppend,
	buildSessionStateUpdate,
	type LiveServerEvent,
} from "@oh-my-pi/pi-coding-agent/live/protocol";
import {
	PublicLiveAdapter,
	STENCIL_TURN_QUIET_MS,
	toPublicLiveMessage,
} from "@oh-my-pi/pi-coding-agent/live/public-protocol";
import { LiveTransport, resolveLiveProvider } from "@oh-my-pi/pi-coding-agent/live/transport";
import { validateStencilLiveVoice } from "@oh-my-pi/pi-coding-agent/live/voices";

/** Variables that would hand the test a real Stencil credential or Cloud deployment. */
const ISOLATED_ENV = ["STENCIL_API_KEY", "STENCIL_CLOUD_URL", "TERN_PANE", "TERN_PANE_SOCKET"];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	savedEnv = Object.fromEntries(ISOLATED_ENV.map(name => [name, process.env[name]]));
	for (const name of ISOLATED_ENV) delete process.env[name];
});

afterEach(() => {
	for (const name in savedEnv) {
		const value = savedEnv[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

function receiveAll(adapter: PublicLiveAdapter, events: object[]): LiveServerEvent[] {
	return events.flatMap(event => adapter.receive(JSON.stringify(event)));
}

describe("Stencil GPT-Live voice validation", () => {
	test("rejects known Codex-only ids, lets documented API voices through with the canonical spelling", () => {
		expect(() => validateStencilLiveVoice("breeze")).toThrow("is a Codex picker id, not a public GPT-Live API voice");
		expect(validateStencilLiveVoice(undefined)).toBeUndefined();
		expect(validateStencilLiveVoice("MARIN")).toBe("marin");
		// A documented API voice the catalog does not enumerate is not rejected.
		expect(validateStencilLiveVoice("vesper")).toBe("vesper");
	});

	test("connect() with a Codex-only id rejects up front and records no upgrade", async () => {
		const cloud = stencilCloud(() => {});
		const transport = new LiveTransport({
			authStorage: {} as AuthStorage,
			provider: "stencil",
			sessionId: "s1",
			instructions: "Be brief.",
			voice: "breeze",
			sdpOffer: "v=0 offer",
			callbacks: { onEvent: () => {}, onLevels: () => {} },
		});
		await expect(transport.connect()).rejects.toThrow("is a Codex picker id, not a public GPT-Live API voice");
		expect(cloud.upgrades).toHaveLength(0);
		cloud.server.stop(true);
	});
});

describe("public GPT-Live adapter", () => {
	test("a role's next turn starts after a pause the other role spoke in, and turns end in timeline order", () => {
		const adapter = new PublicLiveAdapter();
		const events = receiveAll(adapter, [
			{ type: "session.input_transcript.delta", delta: "Run the ", start_ms: 0, end_ms: 400 },
			{ type: "session.input_transcript.delta", delta: "tests.", start_ms: 400, end_ms: 800 },
			{ type: "session.output_transcript.delta", delta: "Sure,", start_ms: 900, end_ms: 1200 },
			{ type: "session.output_transcript.delta", delta: " running them.", start_ms: 1200, end_ms: 1800 },
			{ type: "session.input_transcript.delta", delta: "Thanks.", start_ms: 2000, end_ms: 2300 },
		]);
		expect(events).toEqual([
			{ type: "input_transcript.added", item: { text: "Run the " } },
			{ type: "input_transcript.added", item: { text: "Run the tests." } },
			{ type: "output_transcript.added", item: { text: "Sure," } },
			{ type: "output_transcript.added", item: { text: "Sure, running them." } },
			{ type: "turn.done", turn: { role: "user", transcript: "Run the tests." } },
			{ type: "input_transcript.added", item: { text: "Thanks." } },
		]);
		expect(adapter.endTurns()).toEqual([
			{ type: "turn.done", turn: { role: "assistant", transcript: "Sure, running them." } },
			{ type: "turn.done", turn: { role: "user", transcript: "Thanks." } },
		]);
	});

	// Timings recorded from GPT-Live: the voice answers before the user's last word is transcribed.
	test("the voice answering over the user's last words leaves both utterances whole", () => {
		const adapter = new PublicLiveAdapter();
		const events = receiveAll(adapter, [
			{ type: "session.input_transcript.delta", delta: " Now list three", start_ms: 11800, end_ms: 12400 },
			{ type: "session.input_transcript.delta", delta: " fruits in one", start_ms: 12800, end_ms: 13600 },
			{ type: "session.output_transcript.delta", delta: " Apple,", start_ms: 13600, end_ms: 13800 },
			{ type: "session.input_transcript.delta", delta: " sentence.", start_ms: 14000, end_ms: 14200 },
			{ type: "session.output_transcript.delta", delta: " banana, and orange.", start_ms: 14000, end_ms: 15200 },
		]);
		expect(events.filter(event => event.type === "turn.done")).toEqual([]);
		expect(adapter.endTurns()).toEqual([
			{ type: "turn.done", turn: { role: "user", transcript: "Now list three fruits in one sentence." } },
			{ type: "turn.done", turn: { role: "assistant", transcript: "Apple, banana, and orange." } },
		]);
	});

	test("a delegation ends the user's open turn and carries it as the request", () => {
		const events = receiveAll(new PublicLiveAdapter(), [
			{ type: "session.input_transcript.delta", delta: "Fix the build.", start_ms: 0, end_ms: 900 },
			{
				type: "session.delegation.created",
				delegation: { id: "del_1", type: "delegation", target: "client" },
				offset_ms: 950,
			},
		]);
		expect(events.slice(1)).toEqual([
			{ type: "turn.done", turn: { role: "user", transcript: "Fix the build." } },
			{
				type: "delegation.created",
				item: {
					type: "delegation",
					target: "client",
					id: "del_1",
					content: [{ type: "input_text", text: "Fix the build." }],
				},
			},
		]);
	});

	test("a delegation after the voice answered takes the user's last finished turn", () => {
		const events = receiveAll(new PublicLiveAdapter(), [
			{ type: "session.input_transcript.delta", delta: "Check the logs.", start_ms: 0, end_ms: 900 },
			{ type: "session.output_transcript.delta", delta: "Let me look.", start_ms: 1000, end_ms: 1500 },
			{ type: "session.delegation.created", delegation: { id: "del_2", type: "delegation", target: "client" } },
		]);
		expect(events.at(-1)).toEqual({
			type: "delegation.created",
			item: {
				type: "delegation",
				target: "client",
				id: "del_2",
				content: [{ type: "input_text", text: "Check the logs." }],
			},
		});
		// The voice's acknowledgement stays open: the request turn is the newest finished one.
		expect(events.filter(event => event.type === "turn.done")).toEqual([
			{ type: "turn.done", turn: { role: "user", transcript: "Check the logs." } },
		]);
	});

	test("session.closed finishes open turns before the final usage", () => {
		const events = receiveAll(new PublicLiveAdapter(), [
			{ type: "session.output_transcript.delta", delta: "Goodbye.", start_ms: 0, end_ms: 500 },
			{ type: "session.closed", usage: { seconds: 30, active_seconds: 20 } },
		]);
		expect(events.slice(1)).toEqual([
			{ type: "turn.done", turn: { role: "assistant", transcript: "Goodbye." } },
			{ type: "session.closed", usage: { seconds: 30, active_seconds: 20 } },
		]);
	});

	test("Cloud's error events name the code and message", () => {
		const [event] = new PublicLiveAdapter().receive({
			type: "error",
			event_id: "evt_1",
			error: { type: "invalid_request_error", code: "unavailable", message: "Cloud is restarting." },
		});
		expect(event).toEqual({ type: "error", message: "Stencil live (unavailable): Cloud is restarting." });
	});

	test("appends become commentary for their delegation or for the session", () => {
		expect(toPublicLiveMessage(buildDelegationContextAppend("del_1", "Tests pass.", "commentary"))).toEqual({
			type: "session.commentary.append",
			delegation_id: "del_1",
			content: "Tests pass.",
		});
		expect(toPublicLiveMessage(buildSessionContextAppend("Background job done.", "speakable"))).toEqual({
			type: "session.commentary.append",
			delegation_id: null,
			content: "Background job done.",
		});
		expect(() => toPublicLiveMessage(buildSessionStateUpdate("agent: idle"))).toThrow("session.state.update");
	});
});

describe("live provider resolution", () => {
	function authStorage(codexLogin: boolean, stencilKey?: string): AuthStorage {
		return {
			credentials: { hasOAuth: (provider: string) => codexLogin && provider === "openai-codex" },
			keys: { get: async (provider: string) => (provider === "stencil" ? stencilKey : undefined) },
		} as unknown as AuthStorage;
	}

	test("a forced provider is used without looking at credentials", async () => {
		const none = {} as AuthStorage;
		expect(await resolveLiveProvider("codex", none)).toBe("codex");
		expect(await resolveLiveProvider("stencil", none)).toBe("stencil");
	});

	test("auto prefers a Codex login, else a Stencil credential", async () => {
		expect(await resolveLiveProvider("auto", authStorage(true, "stencil-key"))).toBe("codex");
		expect(await resolveLiveProvider("auto", authStorage(false, "stencil-key"))).toBe("stencil");
	});

	test("auto without either login names both", async () => {
		await expect(resolveLiveProvider("auto", authStorage(false))).rejects.toThrow(
			/OpenAI Codex login.*Stencil account/,
		);
	});
});

type CloudEvent = Record<string, unknown> & { type: string };

/** A local Stencil Cloud `/v1/live/sessions` recording the upgrade and the client's events. */
function stencilCloud(onEvent: (event: CloudEvent, socket: Bun.ServerWebSocket<undefined>) => void) {
	const upgrades: Request[] = [];
	const received: CloudEvent[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, srv) {
			if (new URL(request.url).pathname === "/v1/live/sessions" && srv.upgrade(request)) {
				upgrades.push(request);
				return undefined;
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			message(socket, data) {
				const event = JSON.parse(String(data)) as CloudEvent;
				received.push(event);
				onEvent(event, socket);
			},
		},
	});
	process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${server.port}`;
	process.env.STENCIL_API_KEY = "stencil-test-key";
	return { server, upgrades, received };
}

function stencilTransport(onEvent: (event: LiveServerEvent) => void = () => {}): LiveTransport {
	return new LiveTransport({
		authStorage: {} as AuthStorage,
		provider: "stencil",
		sessionId: "s1",
		instructions: "Be brief.",
		voice: "marin",
		initialItems: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Earlier." }] }],
		sdpOffer: "v=0 offer",
		callbacks: { onEvent, onLevels: () => {} },
	});
}

const DELEGATION = { id: "del_1", type: "delegation", target: "client" };

describe("live transport on Stencil Cloud", () => {
	test("starts the session on Cloud's socket, adapts its events, and closes with the final usage", async () => {
		const delegated = Promise.withResolvers<void>();
		const events: LiveServerEvent[] = [];
		const cloud = stencilCloud((event, socket) => {
			const send = (reply: object) => socket.send(JSON.stringify(reply));
			if (event.type === "session.start") {
				send({
					type: "session.created",
					session: { id: "live_1" },
					transport: { type: "webrtc", sdp: "v=0 answer" },
				});
				send({ type: "session.started", session: { id: "live_1" } });
				send({ type: "session.input_transcript.delta", delta: "Fix the ", start_ms: 0, end_ms: 300 });
				send({ type: "session.input_transcript.delta", delta: "tests.", start_ms: 300, end_ms: 700 });
				send({ type: "session.delegation.created", delegation: DELEGATION, offset_ms: 750 });
			} else if (event.type === "session.close") {
				send({ type: "session.closed", usage: { seconds: 12, active_seconds: 9 } });
				socket.close(1000, "done");
			}
		});
		const transport = stencilTransport(event => {
			events.push(event);
			if (event.type === "delegation.created") delegated.resolve();
		});
		try {
			await transport.connect();
			expect(transport.sdpAnswer).toBe("v=0 answer");
			expect(cloud.received[0]).toEqual({
				type: "session.start",
				session: {
					model: "openai/gpt-live-1.1",
					instructions: "Be brief.",
					audio: { output: { voice: "marin" } },
					delegation: { type: "client" },
					input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Earlier." }] }],
				},
				transport: { type: "webrtc", sdp: "v=0 offer" },
			});
			const [upgrade] = cloud.upgrades;
			expect(upgrade.headers.get("authorization")).toBe("Bearer stencil-test-key");
			expect(upgrade.headers.get("x-session-id")).toBe("s1");
			expect(upgrade.headers.get("x-stencil-client")).toBeTruthy();

			await delegated.promise;
			expect(events).toEqual([
				{ type: "session.started", session: { id: "live_1" } },
				{ type: "input_transcript.added", item: { text: "Fix the " } },
				{ type: "input_transcript.added", item: { text: "Fix the tests." } },
				{ type: "turn.done", turn: { role: "user", transcript: "Fix the tests." } },
				{
					type: "delegation.created",
					item: {
						type: "delegation",
						target: "client",
						id: "del_1",
						content: [{ type: "input_text", text: "Fix the tests." }],
					},
				},
			]);

			await transport.send(buildDelegationContextAppend("del_1", "All green."));
			await expect(transport.send(buildSessionStateUpdate("agent: idle"))).rejects.toThrow("session.state.update");

			await transport.close(true);
			expect(cloud.received.slice(1)).toEqual([
				{ type: "session.commentary.append", delegation_id: "del_1", content: "All green." },
				{ type: "session.close" },
			]);
			expect(transport.usage).toEqual({ usage: { seconds: 12, active_seconds: 9 }, final: true });
		} finally {
			await transport.close();
			cloud.server.stop(true);
		}
	});

	test("open turns end once the transcripts go quiet, without the user speaking again", async () => {
		let said = Promise.withResolvers<void>();
		const events: LiveServerEvent[] = [];
		let cloudSocket: Bun.ServerWebSocket<undefined> | undefined;
		const cloud = stencilCloud((event, socket) => {
			if (event.type !== "session.start") return;
			cloudSocket = socket;
			socket.send(
				JSON.stringify({
					type: "session.created",
					session: { id: "live_1" },
					transport: { type: "webrtc", sdp: "v=0 answer" },
				}),
			);
		});
		const transport = stencilTransport(event => {
			events.push(event);
			if (event.type === "output_transcript.added") said.resolve();
		});
		const say = async (delta: string, start: number) => {
			said = Promise.withResolvers<void>();
			cloudSocket?.send(
				JSON.stringify({ type: "session.output_transcript.delta", delta, start_ms: start, end_ms: start + 300 }),
			);
			await said.promise;
		};
		try {
			await transport.connect();
			vi.useFakeTimers();
			await say("All ", 0);
			// A fragment inside the quiet window restarts it, so the turn outlives the first fragment's deadline.
			vi.advanceTimersByTime(STENCIL_TURN_QUIET_MS - 500);
			await say("green.", STENCIL_TURN_QUIET_MS - 500);
			vi.advanceTimersByTime(STENCIL_TURN_QUIET_MS - 1);
			expect(events.some(event => event.type === "turn.done")).toBe(false);
			vi.advanceTimersByTime(1);
			expect(events.at(-1)).toEqual({ type: "turn.done", turn: { role: "assistant", transcript: "All green." } });
		} finally {
			vi.useRealTimers();
			await transport.close();
			cloud.server.stop(true);
		}
	});

	test("a start Cloud refuses rejects the connect with Cloud's message", async () => {
		const cloud = stencilCloud((event, socket) => {
			if (event.type !== "session.start") return;
			socket.send(
				JSON.stringify({
					type: "error",
					event_id: "evt_1",
					error: {
						type: "invalid_request_error",
						code: "plan_limit",
						message: "Your plan's live minutes are used up.",
						limit_source: "window_7d",
					},
				}),
			);
			socket.close(1008, "plan_limit");
		});
		const transport = stencilTransport();
		try {
			await expect(transport.connect()).rejects.toThrow(
				"Stencil live (plan_limit): Your plan's live minutes are used up.",
			);
		} finally {
			await transport.close();
			cloud.server.stop(true);
		}
	});

	test("a refused upgrade rejects the connect with what Cloud's status means", async () => {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				Response.json({ error: { type: "plan_required", message: "Live needs an omp pass." } }, { status: 402 }),
		});
		process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${server.port}`;
		process.env.STENCIL_API_KEY = "stencil-test-key";
		const transport = stencilTransport();
		try {
			await expect(transport.connect()).rejects.toThrow(
				"Stencil live refused the call (402): live calls need an active omp pass, paid up",
			);
		} finally {
			await transport.close();
			server.stop(true);
		}
	});
});

import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import * as attestation from "@oh-my-pi/pi-coding-agent/live/attestation";
import {
	buildLiveInitialItems,
	type LiveInitialItem,
	type LiveSessionPayload,
} from "@oh-my-pi/pi-coding-agent/live/protocol";
import { LiveTransport } from "@oh-my-pi/pi-coding-agent/live/transport";

afterEach(() => {
	vi.restoreAllMocks();
});

const VOICES = {
	selected: "juniper",
	voices: [
		{ voice: "fathom", name: "Arbor" },
		{ voice: "juniper", name: "Juniper" },
		{ voice: "glimmer", name: "Sol" },
	],
};

const authStorage = {
	oauth: { access: async () => ({ accessToken: "codex-token", accountId: "acct-1" }) },
} as unknown as AuthStorage;

/**
 * Records and refuses signaling so `connect` stops right after sending the session payload.
 */
async function signalCodex(options: { voice?: string; initialItems?: LiveInitialItem[] }, voices = VOICES.voices) {
	vi.spyOn(attestation, "generateCodexAttestation").mockResolvedValue(undefined);
	const voiceRequests: Request[] = [];
	const signals: { headers: Headers; session: LiveSessionPayload }[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? new Request(input, init) : new Request(String(input), init);
		if (request.url.includes("/settings/voices")) {
			voiceRequests.push(request);
			return Response.json({ ...VOICES, voices });
		}
		const body = (await request.json()) as { session: LiveSessionPayload };
		signals.push({ headers: request.headers, session: body.session });
		return new Response("refused by test", { status: 500 });
	}) as typeof fetch);
	const transport = new LiveTransport({
		authStorage,
		sessionId: "s1",
		instructions: "Be brief.",
		sdpOffer: "v=0 offer",
		callbacks: { onEvent: () => {}, onLevels: () => {} },
		...options,
	});
	const outcome = await transport.connect().then(
		() => undefined,
		(error: Error) => error,
	);
	return { outcome, voiceRequests, signals };
}

describe("Codex live voice", () => {
	test("a configured display name opens the call with that voice's id", async () => {
		const { voiceRequests, signals } = await signalCodex({ voice: "sol" });

		expect(voiceRequests.map(request => request.headers.get("authorization"))).toEqual(["Bearer codex-token"]);
		expect(voiceRequests[0]?.headers.get("chatgpt-account-id")).toBe("acct-1");
		expect(signals.map(signal => signal.session.audio)).toEqual([{ output: { voice: "glimmer" } }]);
	});

	test.each([
		["haetsal", "haetsal"],
		[" Hanul ", "hanul"],
		["Rindō", "rindo"],
	])("signals %s even when the settings picker omits it", async (voice, id) => {
		const { signals } = await signalCodex({ voice });

		expect(signals.map(signal => signal.session.audio)).toEqual([{ output: { voice: id } }]);
	});

	test("the account's voice ID takes precedence over a built-in realtime ID", async () => {
		const { signals } = await signalCodex({ voice: "haetsal" }, [{ voice: "account-id", name: "Haetsal" }]);

		expect(signals.map(signal => signal.session.audio)).toEqual([{ output: { voice: "account-id" } }]);
	});

	test("a catalog with no usable IDs fails before signaling a fallback", async () => {
		const blankIds = [
			{ voice: "", name: "Arbor" },
			{ voice: "  ", name: "Haetsal" },
		];
		for (const voices of [[], blankIds]) {
			const { outcome, signals } = await signalCodex({ voice: "haetsal" }, voices);

			expect(outcome?.message).toBe("Codex returned no live voices.");
			expect(signals).toEqual([]);
		}
	});

	test("a blank ID cannot shadow a valid voice in the account catalog", async () => {
		const { signals } = await signalCodex({ voice: "haetsal" }, [
			{ voice: " ", name: "Haetsal" },
			{ voice: "account-id", name: "Haetsal" },
		]);

		expect(signals.map(signal => signal.session.audio)).toEqual([{ output: { voice: "account-id" } }]);
	});

	test("a picker-only suggestion cannot be signaled without an account match", async () => {
		const { outcome, signals } = await signalCodex({ voice: "tonada" }, [{ voice: "juniper", name: "Juniper" }]);

		expect(outcome?.message).toBe('Live voice "tonada" is not available. Account picker voices: Juniper.');
		expect(signals).toEqual([]);
	});

	test("an unknown voice fails before signaling, naming the account's voices", async () => {
		const { outcome, signals } = await signalCodex({ voice: "marin" });

		expect(outcome?.message).toBe(
			'Live voice "marin" is not available. Account picker voices: Arbor (fathom), Juniper, Sol (glimmer).',
		);
		expect(signals).toEqual([]);
	});

	test("without a configured voice the account's selection stays: no list fetch, no voice sent", async () => {
		const { voiceRequests, signals } = await signalCodex({});

		expect(voiceRequests).toEqual([]);
		expect(signals).toHaveLength(1);
		expect(signals[0]?.session).not.toHaveProperty("audio");
	});

	test("signaling leads with the instructions as a developer message, then the earlier conversation", async () => {
		const initialItems = buildLiveInitialItems([
			{ role: "user", text: "Rename the kvd flag" },
			{ role: "assistant", text: "Renamed it. Update the docs too?" },
		]);
		const { signals } = await signalCodex({ initialItems });

		expect(signals[0]?.session.initial_items).toEqual([
			{ type: "message", role: "developer", content: [{ type: "input_text", text: "Be brief." }] },
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Rename the kvd flag" }] },
			{
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Renamed it. Update the docs too?" }],
			},
		]);
		expect(signals[0]?.headers.get("voice-session-id")).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
	});

	test("signaling replaces half an emoji already in the conversation", async () => {
		const initialItems = buildLiveInitialItems([{ role: "assistant", text: "Done \ud83d [interrupted]" }]);
		const { signals } = await signalCodex({ initialItems });

		expect(signals[0]?.session.initial_items?.at(-1)?.content[0].text).toBe("Done \ufffd [interrupted]");
	});
});

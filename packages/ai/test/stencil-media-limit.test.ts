import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generateImage } from "@oh-my-pi/pi-ai";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";

const HOUR_MS = 60 * 60_000;
const CHAT_MODEL = "deepseek/deepseek-v4.1-flash";

/** What each login's requests are refused with; a login without an entry is served. */
type Refusals = Record<string, { window: string; resetsAt: string }>;

describe("a spent plan window on a media request", () => {
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	/** Window the first login to send a request is refused for from then on. */
	let refuseFirst: string | undefined;
	let server: Bun.Server<undefined>;
	let refusals: Refusals;
	let served: string[];
	const resetsAt = new Date(Date.now() + 100 * HOUR_MS).toISOString();

	beforeEach(async () => {
		refusals = {};
		refuseFirst = undefined;
		served = [];
		server = Bun.serve({
			port: 0,
			fetch(request) {
				const login = request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
				served.push(login);
				if (refuseFirst && served.length === 1) refusals[login] = { window: refuseFirst, resetsAt };
				const refusal = refusals[login];
				if (refusal) {
					// Wording no limit classifier knows: only the code says what this is.
					const error = { type: "plan_limit", message: "This does not fit.", ...refusal };
					return Response.json({ error }, { status: 429 });
				}
				return new URL(request.url).pathname.endsWith("/audio/speech")
					? new Response("mp3-bytes")
					: Response.json({ data: [{ b64_json: "aW1hZ2U=", mime_type: "image/png" }] });
			},
		});
		store = await SqliteAuthCredentialStore.open(":memory:");
		storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
	});

	afterEach(async () => {
		storage.close();
		await server.stop(true);
	});

	const logIn = (...logins: string[]) =>
		storage.credentials.set(
			"stencil",
			logins.map(access => ({
				type: "oauth" as const,
				access,
				refresh: `refresh-${access}`,
				expires: Date.now() + HOUR_MS,
				accountId: `account-${access}`,
			})),
		);

	function model(api: Api, id: string): Model<Api> {
		return buildModel({
			id,
			name: id,
			api,
			provider: "stencil",
			baseUrl: `http://127.0.0.1:${server.port}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: null,
			maxTokens: null,
		});
	}

	const paint = (id = "fal/image") =>
		generateImage(
			model("openai-images", id),
			{ prompt: "x" },
			{ apiKey: storage.keys.resolver("stencil", { modelId: id }) },
		);
	const speak = () =>
		synthesizeSpeech(
			model("openai-speech", "fal/speech"),
			{ text: "x", format: "mp3" },
			{ apiKey: storage.keys.resolver("stencil", { modelId: "fal/speech" }) },
		);
	/** Scope of every stored block ("" is the whole login), each of which must last until the stated reset. */
	const blockScopes = () =>
		store
			.listCredentialBlocks(store.listAuthCredentials("stencil").map(entry => entry.id))
			.map(({ blockScope, blockedUntilMs }) => {
				expect(Math.abs(blockedUntilMs - Date.parse(resetsAt))).toBeLessThan(60_000);
				return blockScope;
			})
			.sort();

	it("switches to a login with budget left, and keeps chat on both", async () => {
		await logIn("login-a", "login-b");
		refuseFirst = "30d";
		for (const run of [paint, speak]) {
			refusals = {};
			served = [];
			await run();
			expect(served).toHaveLength(2);
			expect(new Set(served).size).toBe(2);
		}
		expect(blockScopes()).toEqual(["model-limit:fal/image", "model-limit:fal/speech"]);
		expect(await storage.keys.get("stencil", "chat", { modelId: CHAT_MODEL })).toMatch(/^login-[ab]$/);
	});

	it("names the reset when no other login is left, again on the next request, while chat stays usable", async () => {
		await logIn("login-a");
		refusals = { "login-a": { window: "30d", resetsAt } };
		for (const run of [paint, speak, paint]) await expect(run()).rejects.toThrow(`will reset at ${resetsAt}`);
		expect(blockScopes()).toEqual(["model-limit:fal/image", "model-limit:fal/speech"]);
		expect(await storage.keys.get("stencil", "chat", { modelId: CHAT_MODEL })).toBe("login-a");
	});

	it("limits the whole login when a window it shares with chat ran out", async () => {
		await logIn("login-a");
		refusals = { "login-a": { window: "5h", resetsAt } };
		await expect(paint("xai/grok-imagine-image")).rejects.toThrow(`will reset at ${resetsAt}`);
		expect(blockScopes()).toEqual([""]);
	});
});

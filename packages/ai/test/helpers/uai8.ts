import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai/types";

export function assistantTurn(
	turn: Pick<AssistantMessage, "api" | "provider" | "model" | "content"> & Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...turn,
	};
}

/** Inspect serialization without sending a request. */
export async function capturePayload<
	T,
	M,
	O extends { signal?: AbortSignal; onPayload?: (payload: unknown) => unknown },
>(
	stream: (model: M, context: Context, options: O) => { result(): Promise<AssistantMessage> },
	model: M,
	context: Context,
	options: O,
): Promise<T> {
	const captured: { payload?: T } = {};
	const controller = new AbortController();
	const result = await stream(model, context, {
		...options,
		signal: controller.signal,
		onPayload: (payload: unknown) => {
			captured.payload = payload as T;
			controller.abort();
		},
	}).result();
	if (captured.payload === undefined) throw new Error(result.errorMessage ?? "No request payload captured");
	return captured.payload;
}

export async function withAuth(run: (storage: AuthStorage) => Promise<void>) {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	try {
		const auth = new AuthStorage(store);
		await auth.credentials.reload();
		await run(auth);
	} finally {
		store.close();
	}
}

export function verifyKeyLogin(provider: string, label: string, modelsUrl: string, status: number) {
	return withAuth(async auth => {
		const key = "pasted-key";
		const login = auth.oauth.login(provider, {
			onAuth: () => {},
			onPrompt: async () => key,
			fetch: async (input, init) => {
				expect(String(input)).toBe(modelsUrl);
				expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${key}`);
				return status === 200
					? Response.json({ data: [{ id: "model" }] })
					: new Response("Unauthorized", { status });
			},
		});
		if (status === 200) {
			await login;
			expect(await auth.credentials.get(provider)).toEqual({ type: "api_key", key, source: "login" });
		} else {
			await expect(login).rejects.toThrow(`${label} API key validation failed (401)`);
			expect(await auth.credentials.get(provider)).toBeUndefined();
		}
	});
}

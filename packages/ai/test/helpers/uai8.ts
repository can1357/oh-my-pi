import { expect } from "bun:test";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai/types";
import { assistant } from "./uai5";
import { withAuthStorage } from "./uai9";

export function assistantTurn(
	turn: Pick<AssistantMessage, "api" | "provider" | "model" | "content"> & Partial<AssistantMessage>,
): AssistantMessage {
	return assistant(turn.content, turn);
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

export const withAuth = withAuthStorage;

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

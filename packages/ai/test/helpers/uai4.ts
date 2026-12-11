import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { type BedrockCapture, capturingBedrockFetch } from "./bedrock-stream";

export async function bedrockRequest<T>(
	model: Model<"bedrock-converse-stream">,
	context: Context,
	options?: Parameters<typeof streamBedrock>[2],
): Promise<T> {
	const seen: BedrockCapture = {};
	await streamBedrock(model, context, {
		bearerToken: "test-token",
		...options,
		fetch: capturingBedrockFetch(seen),
	}).result();
	if (!seen.body) throw new Error("Bedrock did not send a request");
	return seen.body as T;
}

export async function simplePayload<T, TApi extends Api = Api>(
	model: Model<TApi>,
	context: Context,
	options: SimpleStreamOptions,
): Promise<T> {
	const controller = new AbortController();
	let captured: T | undefined;
	await streamSimple(model, context, {
		apiKey: "test-key",
		...options,
		signal: controller.signal,
		onPayload: payload => {
			captured = payload as T;
			controller.abort();
		},
	}).result();
	if (captured === undefined) throw new Error("streamSimple did not build a payload");
	return captured;
}

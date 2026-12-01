/**
 * Structured-output (`json_object` / `json_schema`) bridging for the auth-gateway
 * chat routes.
 *
 * Both OpenAI-style routes land the client's request on
 * `AuthGatewayParsedRequestOptions.responseFormat` in the Chat Completions
 * `response_format` shape: `/v1/chat/completions` verbatim, `/v1/responses`
 * via {@link responseFormatFromTextFormat}. {@link withResponseFormat} writes it
 * back onto the upstream payload in the target API's own shape. Upstream APIs
 * without a structured-output field get a 400 instead of unconstrained text
 * served as a 200 (#20815).
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Api, Model } from "../types";

/**
 * The requested format when it asks for structured output, or `undefined` when
 * absent or `{ type: "text" }` (the default every API already serves).
 */
export function structuredResponseFormat(format: unknown): unknown {
	if (format == null) return undefined;
	if (isRecord(format) && format.type === "text") return undefined;
	return format;
}

/**
 * Converts a Responses `text.format` into the Chat Completions `response_format`
 * shape. Only `json_schema` differs: Responses inlines `name`/`schema`/`strict`/
 * `description`, Chat nests them under `json_schema`.
 */
export function responseFormatFromTextFormat(format: unknown): unknown {
	if (!isRecord(format) || format.type !== "json_schema") return format;
	const { type, ...jsonSchema } = format;
	return { type, json_schema: jsonSchema };
}

/** Inverse of {@link responseFormatFromTextFormat}. */
function textFormatFromResponseFormat(format: unknown): unknown {
	if (!isRecord(format) || format.type !== "json_schema" || !isRecord(format.json_schema)) return format;
	return { type: format.type, ...format.json_schema };
}

/** Whether {@link withResponseFormat} can carry structured output to an upstream speaking `api`. */
export function supportsResponseFormat(api: Api): boolean {
	return api === "openai-completions" || api === "openai-responses" || api === "azure-openai-responses";
}

/**
 * Adds a structured `format` (Chat Completions shape) to an upstream request
 * payload: `response_format` for Chat Completions, `text.format` for Responses.
 * Callers MUST check {@link supportsResponseFormat} first; other APIs return
 * the payload unchanged.
 */
export function withResponseFormat(
	api: Api,
	payload: Record<string, unknown>,
	format: unknown,
): Record<string, unknown> {
	switch (api) {
		case "openai-completions":
			return { ...payload, response_format: format };
		case "openai-responses":
		case "azure-openai-responses":
			return {
				...payload,
				text: { ...(isRecord(payload.text) ? payload.text : {}), format: textFormatFromResponseFormat(format) },
			};
		default:
			return payload;
	}
}

/** 400 message for a structured-output request routed to an upstream that cannot honor it. */
export function responseFormatUnsupported(model: Model<Api>): string {
	return `structured output (response_format / text.format) is not supported by ${model.provider}/${model.id} (${model.api}); put the schema in the prompt or force a tool call instead`;
}

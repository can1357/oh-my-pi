/**
 * Structured output (`json_object` / `json_schema`) across the OpenAI wires.
 *
 * Chat Completions nests the schema (`response_format.json_schema.schema`)
 * while Responses keeps it inline (`text.format.schema`). Parsed gateway
 * requests carry the Chat Completions shape in `options.responseFormat`.
 */

import { isRecord } from "@oh-my-pi/pi-utils";
import type { Api, Model } from "../types";

/** Responses `text.format` in the Chat Completions `response_format` shape. Only `json_schema` differs. */
export function responseFormatFromTextFormat(format: unknown): unknown {
	if (!isRecord(format) || format.type !== "json_schema") return format;
	const { type, ...schema } = format;
	return { type, json_schema: schema };
}

/**
 * The client's format when it asks for structured output (`json_object` /
 * `json_schema`), or `undefined` when absent or `{type:"text"}` (the default
 * every API already serves).
 */
export function structuredResponseFormat(responseFormat: unknown): unknown {
	return isRecord(responseFormat) && responseFormat.type === "text" ? undefined : responseFormat;
}

/** Copy of an upstream `payload` asking for `format`, or `undefined` when `api` has no field for it. */
export function withResponseFormat(api: Api, payload: unknown, format: unknown): Record<string, unknown> | undefined {
	const body = payload as Record<string, unknown>;
	switch (api) {
		case "openai-completions":
			return { ...body, response_format: format };
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses": {
			const inline =
				isRecord(format) && isRecord(format.json_schema) ? { ...format.json_schema, type: format.type } : format;
			return { ...body, text: { ...(body.text as object | undefined), format: inline } };
		}
		default:
			return undefined;
	}
}

/** Rejection for a model whose API would return unconstrained text as a 200, so the caller can fall back on purpose. */
export function responseFormatUnsupported(model: Model<Api>): string {
	return `structured output (response_format / text.format) is not supported by ${model.provider}/${model.id} (${model.api}); put the schema in the prompt or force a tool call instead`;
}

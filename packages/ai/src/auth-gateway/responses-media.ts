/**
 * Which media references of a `/v1/responses` request an upstream API can carry.
 *
 * The gateway has no fetcher, so a remote image or an OpenAI-hosted file only
 * works where the upstream resolves it. An encoder without a field for the
 * reference would send an empty image or drop the block, so the route refuses
 * the request instead. Inline images pass everywhere.
 */

import { $env } from "@oh-my-pi/pi-utils";
import type { Api, Context, Model } from "../types";
import { hasOpenAIResponsesInputFile } from "../utils";

/** APIs that resolve OpenAI file ids. */
const OPENAI_FILE_ID_APIS: Partial<Record<Api, true>> = {
	"openai-responses": true,
	"azure-openai-responses": true,
	"openai-codex-responses": true,
};

/** APIs whose encoder sends an image's `url`; the others send only its `data`. */
const IMAGE_URL_APIS: Partial<Record<Api, true>> = {
	...OPENAI_FILE_ID_APIS,
	"openai-completions": true,
	openrouter: true,
	"anthropic-messages": true,
	"google-generative-ai": true,
	"google-vertex": true,
};

/** Whether requests for `model` replay native Responses items, the only place an `input_file` survives parsing. */
function replaysResponsesItems(model: Model<Api>): boolean {
	return (
		OPENAI_FILE_ID_APIS[model.api] === true || (model.api === "openrouter" && $env.PI_OPENROUTER_RESPONSES !== "0")
	);
}

/** Why `model` cannot be sent the media in a parsed Responses `context`, or `undefined` when it can. */
export function responsesMediaRejection(model: Model<Api>, context: Context): string | undefined {
	const target = `${model.provider}/${model.id} (${model.api})`;
	for (const message of context.messages) {
		if (message.role === "assistant") continue;
		if (
			message.role !== "toolResult" &&
			message.providerPayload?.type === "openaiResponsesHistory" &&
			hasOpenAIResponsesInputFile(message.providerPayload.items) &&
			!replaysResponsesItems(model)
		) {
			return `input_file blocks require a Responses-compatible upstream model; ${target} cannot take them`;
		}
		if (typeof message.content === "string") continue;
		for (const block of message.content) {
			if (block.type !== "image") continue;
			if (block.providerFile && !OPENAI_FILE_ID_APIS[model.api]) {
				return `OpenAI image file IDs require a Responses-compatible upstream model; ${target} cannot resolve them`;
			}
			if (block.url && !IMAGE_URL_APIS[model.api]) {
				return `Image URLs are not supported by ${target}; send the image as a base64 data URI instead`;
			}
		}
	}
	return undefined;
}

import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { assistant } from "./helpers/tai7";

function providerError(errorMessage: string, overrides?: Partial<AssistantMessage>): AssistantMessage {
	return assistant([], { api: "anthropic-messages", stopReason: "error", errorMessage, ...overrides });
}

describe("AIError.isImageRejection", () => {
	it.each([
		["invalid image", "400 Bad Request: invalid image data"],
		["could not process image", "400 invalid_request_error: Could not process image"],
		["unsupported image format", "400 invalid_request_error: unsupported image format: image/heic"],
		["unsupported image MIME type", "400 Bad Request: Unsupported MIME type: image/heic"],
		[
			"image dimensions",
			"400 invalid_request_error: At least one of the image dimensions exceed max allowed size: 8000 pixels",
		],
		["invalid base64 image", "422 invalid_request_error: invalid base64 image"],
		["image_url rejected", "400 invalid_request_error: messages.0.content.1.image_url was rejected"],
		["input_image rejected", "422 invalid_request_error: input_image is not supported by this model"],
		["responses input image path", "400 invalid_request_error: input.0.content.1.input_image: invalid payload"],
		["vision capability unsupported", "400 Bad Request: This model does not support vision inputs"],
		["image input unsupported for this model", "400 Bad Request: Image input for this model is not supported"],
		["image input unsupported for named model", "400 Bad Request: Image input for model gpt-4 is not supported"],
		["too many images", "400 invalid_request_error: Request contains too many images (105 > 100)"],
		[
			"maximum number of images",
			"400 Bad Request: You have exceeded the maximum number of images allowed per request (50)",
		],
		["at most N images", "400 invalid_request_error: At most 100 images may be provided in a single request"],
		["image count limit", "400 Bad Request: Image count limit exceeded (max 50)"],
		["only N image allowed", "422 Unprocessable Entity: Only 1 image is allowed per request"],
		["status-less invalid image", "invalid image data"],
		["status-less image input error", "image input error: could not process image"],
	])("recognizes %s", (_label, text) => {
		expect(AIError.isImageRejection(providerError(text))).toBe(true);
	});

	it.each([
		["effort validation", "400 invalid_request_error: reasoning_effort is not supported for this model"],
		["thinking signature", "400 invalid_request_error: Invalid `signature` in `thinking` block"],
		["rate limit", "429 Too Many Requests: could not process image"],
		["server error", "500 Internal Server Error: could not process image"],
		["context overflow", "400 invalid_request_error: prompt is too long: 213500 tokens > 200000 maximum"],
		["image with token overflow", "400 Bad Request: Invalid image data: prompt is too long (too many tokens)"],
		["tool schema", "400 invalid_request_error: tools.0.custom.input_schema: invalid image property in schema"],
		["bare 404 code", "upstream code 404: could not process image"],
		["bare 429 code", "upstream code 429: could not process image"],
		["bare 503 code", "upstream code 503: could not process image"],
		["text content mentioning image", "400 invalid_request_error: messages.0.content.0.text: invalid value 'image'"],
		["invalid model containing vision", "400 Bad Request: Invalid model: llava-vision"],
		["model containing vision not found", "400 Bad Request: model 'gpt-4-vision-preview' not found"],
		["model containing vision does not exist", "400 Bad Request: The model 'claude-vision' does not exist"],
		["model named vision unsupported", "400 Bad Request: model vision is not supported"],
		["model containing image unsupported", "400 Bad Request: model 'gpt-image-1' is not supported"],
		["non-image MIME application/pdf", "400 Bad Request: Unsupported MIME type: application/pdf"],
		["non-image MIME audio/mpeg", "400 invalid_request_error: unsupported media_type: audio/mpeg"],
		[
			"non-image MIME listing allowed image types",
			"400 Bad Request: Unsupported MIME type: application/pdf (only image/png supported)",
		],
		["explicit retry request", "400 Failed to fetch image from URL, please retry"],
		["try-again advice", "422 Failed to fetch image from URL, try again"],
		["image fetch timeout", "400 Failed to fetch image: download timed out"],
		["temporary image fetch error", "400 Failed to fetch image: storage temporarily unavailable"],
		["flaky Aliyun gateway", "400 Could not process image: The provided URL does not appear to be valid"],
		[
			"signed-content rejection",
			"400 messages.0.content.0.thinking: latest assistant message cannot be modified; invalid image data",
		],
		["payload rejection 413", "request_too_large: image is too large (413)"],
	])("does not treat %s as a rejected image", (_label, text) => {
		expect(AIError.isImageRejection(providerError(text))).toBe(false);
	});

	it.each([
		["transient", AIError.Flag.Transient],
		["auth", AIError.Flag.AuthFailed],
		["usage limit", AIError.Flag.UsageLimit],
		["grammar", AIError.Flag.Grammar],
		["account policy", AIError.Flag.AccountPolicy],
		["content blocked", AIError.Flag.ContentBlocked],
		["spent transport retries", AIError.Flag.RetriesExhausted],
		["payload rejection", AIError.Flag.PayloadRejected],
	] as const)("defers to a provider's %s classification even with image-validation wording", (_label, flag) => {
		const message = providerError("400 Could not process image", { errorId: AIError.create(flag) });
		expect(AIError.isImageRejection(message)).toBe(false);
	});

	it("preserves an image when a normalized provider diagnostic advises retrying", () => {
		const message = providerError("400 Could not process image from URL, please retry", {
			errorClassificationMessage: "400 Could not process image",
		});
		expect(AIError.isImageRejection(message)).toBe(false);
	});

	it("keeps an image dimension limit recoverable despite the generic overflow flag", () => {
		const message = providerError("400 Bad Request: image exceeds the limit of 8000 pixels", { errorStatus: 400 });
		expect(AIError.is(AIError.classifyMessage(message), AIError.Flag.ContextOverflow)).toBe(true);
		expect(AIError.isImageRejection(message)).toBe(true);
	});
});

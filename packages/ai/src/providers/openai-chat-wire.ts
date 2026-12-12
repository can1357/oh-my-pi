/**
 * OpenAI Chat Completions API wire types.
 */

import type { ChatModel, Metadata, ResponseFormatJSONObject, ResponseFormatText } from "./openai-responses-wire";
export type { ChatModel, Metadata, ResponseFormatJSONObject, ResponseFormatText };

export interface FunctionDefinition {
	name: string;
	description?: string;
	parameters?: FunctionParameters;
	strict?: boolean | null;
}

export type FunctionParameters = {
	[key: string]: unknown;
};

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | null;

export interface ResponseFormatJSONSchema {
	json_schema: ResponseFormatJSONSchemaJSONSchema;
	type: "json_schema";
}

export interface ResponseFormatJSONSchemaJSONSchema {
	name: string;
	description?: string;
	schema?: {
		[key: string]: unknown;
	};
	strict?: boolean | null;
}

export interface CompletionUsage {
	completion_tokens: number;
	prompt_tokens: number;
	total_tokens: number;
	completion_tokens_details?: CompletionUsageCompletionTokensDetails;
	prompt_tokens_details?: CompletionUsagePromptTokensDetails;
}

export interface CompletionUsageCompletionTokensDetails {
	accepted_prediction_tokens?: number;
	audio_tokens?: number;
	reasoning_tokens?: number;
	rejected_prediction_tokens?: number;
}

export interface CompletionUsagePromptTokensDetails {
	audio_tokens?: number;
	cached_tokens?: number;
}

export interface ChatCompletionContentPartText {
	text: string;
	type: "text";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

export interface ChatCompletionContentPartImage {
	image_url: ChatCompletionContentPartImageImageURL;
	type: "image_url";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

export interface ChatCompletionContentPartImageImageURL {
	url: string;
	detail?: "auto" | "low" | "high";
}

export interface ChatCompletionContentPartInputAudio {
	input_audio: ChatCompletionContentPartInputAudioInputAudio;
	type: "input_audio";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

export interface ChatCompletionContentPartInputAudioInputAudio {
	data: string;
	format: "wav" | "mp3";
}

/** Audio part for Qwen / vLLM hosts (`openai-audio-input-format`). */
export interface ChatCompletionContentPartAudioUrl {
	audio_url: { url: string };
	type: "audio_url";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

/** Video part for vLLM / SGLang / Qwen Omni servers. */
export interface ChatCompletionContentPartVideoUrl {
	video_url: { url: string };
	type: "video_url";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

/** Raw base64 or URL video part for llama.cpp `llama-server`. */
export interface ChatCompletionContentPartInputVideo {
	input_video: { data?: string; url?: string; format?: string };
	type: "input_video";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

export interface ChatCompletionContentPartFile {
	file: ChatCompletionContentPartFileFile;
	type: "file";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

export interface ChatCompletionContentPartFileFile {
	file_data?: string;
	file_id?: string;
	filename?: string;
}

export interface ChatCompletionContentPartRefusal {
	refusal: string;
	type: "refusal";
	prompt_cache_breakpoint?: { mode: "explicit" };
}

export type ChatCompletionContentPart =
	| ChatCompletionContentPartText
	| ChatCompletionContentPartImage
	| ChatCompletionContentPartInputAudio
	| ChatCompletionContentPartAudioUrl
	| ChatCompletionContentPartVideoUrl
	| ChatCompletionContentPartInputVideo
	| ChatCompletionContentPartFile;

export interface ChatCompletionMessageFunctionToolCall {
	id: string;
	function: ChatCompletionMessageFunctionToolCallFunction;
	type: "function";
}

export interface ChatCompletionMessageFunctionToolCallFunction {
	arguments: string;
	name: string;
}

export interface ChatCompletionMessageCustomToolCall {
	id: string;
	custom: ChatCompletionMessageCustomToolCallCustom;
	type: "custom";
}

export interface ChatCompletionMessageCustomToolCallCustom {
	input: string;
	name: string;
}

export type ChatCompletionMessageToolCall = ChatCompletionMessageFunctionToolCall | ChatCompletionMessageCustomToolCall;

export interface ChatCompletionDeveloperMessageParam {
	content: string | Array<ChatCompletionContentPartText>;
	role: "developer";
	name?: string;
}

export interface ChatCompletionSystemMessageParam {
	content: string | Array<ChatCompletionContentPartText>;
	role: "system";
	name?: string;
}

export interface ChatCompletionUserMessageParam {
	content: string | Array<ChatCompletionContentPart>;
	role: "user";
	name?: string;
}

export interface ChatCompletionMistralThinkingPart {
	type: "thinking";
	thinking: ChatCompletionContentPartText[];
}

export interface ChatCompletionAssistantMessageParam {
	role: "assistant";
	audio?: ChatCompletionAssistantMessageParamAudio | null;
	content?:
		| string
		| Array<ChatCompletionContentPartText | ChatCompletionContentPartRefusal | ChatCompletionMistralThinkingPart>
		| null;
	function_call?: ChatCompletionAssistantMessageParamFunctionCall | null;
	name?: string;
	refusal?: string | null;
	tool_calls?: Array<ChatCompletionMessageToolCall>;
}

export interface ChatCompletionAssistantMessageParamAudio {
	id: string;
}

export interface ChatCompletionAssistantMessageParamFunctionCall {
	arguments: string;
	name: string;
}

export interface ChatCompletionToolMessageParam {
	content: string | Array<ChatCompletionContentPartText>;
	role: "tool";
	tool_call_id: string;
}

export interface ChatCompletionFunctionMessageParam {
	content: string | null;
	name: string;
	role: "function";
}

export type ChatCompletionMessageParam =
	| ChatCompletionDeveloperMessageParam
	| ChatCompletionSystemMessageParam
	| ChatCompletionUserMessageParam
	| ChatCompletionAssistantMessageParam
	| ChatCompletionToolMessageParam
	| ChatCompletionFunctionMessageParam;

export interface ChatCompletionFunctionTool {
	function: FunctionDefinition;
	type: "function";
}

export interface ChatCompletionCustomTool {
	custom: ChatCompletionCustomToolCustom;
	type: "custom";
}

export interface ChatCompletionCustomToolCustom {
	name: string;
	description?: string;
	format?: ChatCompletionCustomToolCustomText | ChatCompletionCustomToolCustomGrammar;
}

export interface ChatCompletionCustomToolCustomText {
	type: "text";
}

export interface ChatCompletionCustomToolCustomGrammar {
	grammar: ChatCompletionCustomToolCustomGrammarGrammar;
	type: "grammar";
}

export interface ChatCompletionCustomToolCustomGrammarGrammar {
	definition: string;
	syntax: "lark" | "regex";
}

export type ChatCompletionTool = ChatCompletionFunctionTool | ChatCompletionCustomTool;

export interface ChatCompletionAllowedTools {
	mode: "auto" | "required";
	tools: Array<{
		[key: string]: unknown;
	}>;
}

export interface ChatCompletionAllowedToolChoice {
	allowed_tools: ChatCompletionAllowedTools;
	type: "allowed_tools";
}

export interface ChatCompletionNamedToolChoice {
	function: ChatCompletionNamedToolChoiceFunction;
	type: "function";
}

export interface ChatCompletionNamedToolChoiceFunction {
	name: string;
}

export interface ChatCompletionNamedToolChoiceCustom {
	custom: ChatCompletionNamedToolChoiceCustomCustom;
	type: "custom";
}

export interface ChatCompletionNamedToolChoiceCustomCustom {
	name: string;
}

export type ChatCompletionToolChoiceOption =
	| "none"
	| "auto"
	| "required"
	| ChatCompletionAllowedToolChoice
	| ChatCompletionNamedToolChoice
	| ChatCompletionNamedToolChoiceCustom;

export interface ChatCompletionTokenLogprob {
	token: string;
	bytes: Array<number> | null;
	logprob: number;
	top_logprobs: Array<ChatCompletionTokenLogprobTopLogprob>;
}

export interface ChatCompletionTokenLogprobTopLogprob {
	token: string;
	bytes: Array<number> | null;
	logprob: number;
}

export interface ChatCompletionChunk {
	id: string;
	choices: Array<ChatCompletionChunkChoice>;
	created: number;
	model: string;
	object: "chat.completion.chunk";
	moderation?: ChatCompletionChunkModeration | null;
	service_tier?: "auto" | "default" | "flex" | "scale" | "priority" | "ultrafast" | null;
	system_fingerprint?: string;
	usage?: CompletionUsage | null;
}

export declare namespace ChatCompletionChunk {
	export type Choice = ChatCompletionChunkChoice;
	export type Moderation = ChatCompletionChunkModeration;
}

export interface ChatCompletionChunkChoice {
	delta: ChatCompletionChunkChoiceDelta;
	finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | "function_call" | null;
	index: number;
	logprobs?: ChatCompletionChunkChoiceLogprobs | null;
}

export interface ChatCompletionChunkChoiceDelta {
	content?: string | null;
	function_call?: ChatCompletionChunkChoiceDeltaFunctionCall;
	refusal?: string | null;
	role?: "developer" | "system" | "user" | "assistant" | "tool";
	tool_calls?: Array<ChatCompletionChunkChoiceDeltaToolCall>;
}

export interface ChatCompletionChunkChoiceDeltaFunctionCall {
	arguments?: string;
	name?: string;
}

export interface ChatCompletionChunkChoiceDeltaToolCall {
	index: number;
	id?: string;
	function?: ChatCompletionChunkChoiceDeltaToolCallFunction;
	type?: "function";
}

export interface ChatCompletionChunkChoiceDeltaToolCallFunction {
	arguments?: string;
	name?: string;
}

export interface ChatCompletionChunkChoiceLogprobs {
	content: Array<ChatCompletionTokenLogprob> | null;
	refusal: Array<ChatCompletionTokenLogprob> | null;
}

export interface ChatCompletionChunkModeration {
	input: ChatCompletionChunkModerationResults | ChatCompletionChunkModerationError;
	output: ChatCompletionChunkModerationResults | ChatCompletionChunkModerationError;
}

export interface ChatCompletionChunkModerationResults {
	model: string;
	results: Array<ChatCompletionChunkModerationResult>;
	type: "moderation_results";
}

export interface ChatCompletionChunkModerationResult {
	categories: {
		[key: string]: boolean;
	};
	category_applied_input_types: {
		[key: string]: Array<"text" | "image">;
	};
	category_scores: {
		[key: string]: number;
	};
	flagged: boolean;
	model: string;
	type: "moderation_result";
}

export interface ChatCompletionChunkModerationError {
	code: string;
	message: string;
	type: "error";
}

export interface ChatCompletionAudioParam {
	format: "wav" | "aac" | "mp3" | "flac" | "opus" | "pcm16";
	voice:
		| string
		| "alloy"
		| "ash"
		| "ballad"
		| "coral"
		| "echo"
		| "sage"
		| "shimmer"
		| "verse"
		| "marin"
		| "cedar"
		| ChatCompletionAudioParamID;
}

export interface ChatCompletionAudioParamID {
	id: string;
}

export interface ChatCompletionFunctionCallOption {
	name: string;
}

export interface ChatCompletionPredictionContent {
	content: string | Array<ChatCompletionContentPartText>;
	type: "content";
}

export interface ChatCompletionStreamOptions {
	include_obfuscation?: boolean;
	include_usage?: boolean;
}

export interface ChatCompletionCreateParamsFunction {
	name: string;
	description?: string;
	parameters?: FunctionParameters;
}

export interface ChatCompletionCreateParamsModeration {
	model: string;
}

export interface ChatCompletionCreateParamsWebSearchOptions {
	search_context_size?: "low" | "medium" | "high";
	user_location?: ChatCompletionCreateParamsWebSearchOptionsUserLocation | null;
}

export interface ChatCompletionCreateParamsWebSearchOptionsUserLocation {
	approximate: ChatCompletionCreateParamsWebSearchOptionsUserLocationApproximate;
	type: "approximate";
}

export interface ChatCompletionCreateParamsWebSearchOptionsUserLocationApproximate {
	city?: string;
	country?: string;
	region?: string;
	timezone?: string;
}

export interface ChatCompletionCreateParamsBase {
	messages: Array<ChatCompletionMessageParam>;
	model: (string & {}) | ChatModel;
	audio?: ChatCompletionAudioParam | null;
	frequency_penalty?: number | null;
	function_call?: "none" | "auto" | ChatCompletionFunctionCallOption;
	functions?: Array<ChatCompletionCreateParamsFunction>;
	logit_bias?: {
		[key: string]: number;
	} | null;
	logprobs?: boolean | null;
	max_completion_tokens?: number | null;
	max_tokens?: number | null;
	metadata?: Metadata | null;
	modalities?: Array<"text" | "audio"> | null;
	moderation?: ChatCompletionCreateParamsModeration | null;
	n?: number | null;
	parallel_tool_calls?: boolean;
	prediction?: ChatCompletionPredictionContent | null;
	presence_penalty?: number | null;
	prompt_cache_key?: string;
	prompt_cache_retention?: "in_memory" | "24h" | null;
	prompt_cache_options?: { mode: "implicit" | "explicit"; ttl?: "30m" };
	reasoning_effort?: ReasoningEffort | null;
	response_format?: ResponseFormatText | ResponseFormatJSONSchema | ResponseFormatJSONObject;
	safety_identifier?: string;
	seed?: number | null;
	service_tier?: "auto" | "default" | "flex" | "scale" | "priority" | "ultrafast" | null;
	stop?: string | null | Array<string>;
	store?: boolean | null;
	stream?: boolean | null;
	stream_options?: ChatCompletionStreamOptions | null;
	temperature?: number | null;
	tool_choice?: ChatCompletionToolChoiceOption;
	tools?: Array<ChatCompletionTool>;
	top_logprobs?: number | null;
	top_p?: number | null;
	user?: string;
	verbosity?: "low" | "medium" | "high" | null;
	web_search_options?: ChatCompletionCreateParamsWebSearchOptions;
}

export interface ChatCompletionCreateParamsNonStreaming extends ChatCompletionCreateParamsBase {
	stream?: false | null;
}

export interface ChatCompletionCreateParamsStreaming extends ChatCompletionCreateParamsBase {
	stream: true;
}

export type ChatCompletionCreateParams = ChatCompletionCreateParamsNonStreaming | ChatCompletionCreateParamsStreaming;

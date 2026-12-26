import {
	ANTHROPIC_RESULT_OPENERS,
	ANTHROPIC_THINKING_TAG_PREFIXES,
	AnthropicInbandScanner,
	type AnthropicInbandScannerConfig,
	invokeDialectMarkup,
	invokeDialectRenderers,
	renderFunctionResults,
} from "./anthropic";
import dialectPrompt from "./minimax.md" with { type: "text" };
import type { DialectDefinition } from "./types";

const MINIMAX_WRAPPER_TAGS: Readonly<Record<string, true>> = { tool_call: true };
const MINIMAX_BASE_TAG_PREFIXES = [
	"<minimax:tool_call",
	"</minimax:tool_call",
	"<tool_call",
	"</tool_call",
	"<invoke",
	"</invoke",
	"<parameter",
	"</parameter",
] as const;
const MINIMAX_ALL_TAG_PREFIXES = [...MINIMAX_BASE_TAG_PREFIXES, ...ANTHROPIC_THINKING_TAG_PREFIXES] as const;
const MINIMAX_SCANNER_CONFIG: AnthropicInbandScannerConfig = {
	wrapperTags: MINIMAX_WRAPPER_TAGS,
	baseTagPrefixes: MINIMAX_BASE_TAG_PREFIXES,
	allTagPrefixes: MINIMAX_ALL_TAG_PREFIXES,
};

const definition: DialectDefinition = {
	dialect: "minimax",
	prompt: dialectPrompt,
	resultOpeners: ANTHROPIC_RESULT_OPENERS,
	markup: invokeDialectMarkup(MINIMAX_WRAPPER_TAGS),
	createScanner: options => new AnthropicInbandScanner(options, MINIMAX_SCANNER_CONFIG),
	...invokeDialectRenderers("minimax:tool_call", renderFunctionResults),
};

export default definition;

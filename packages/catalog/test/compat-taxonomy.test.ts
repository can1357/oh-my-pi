import { describe, expect, test } from "bun:test";
import {
	billingVariantPlain,
	classifyModel,
	collapseVariantId,
	frontierMarkerPlain,
	routingVariantPlain,
} from "../src/compat/taxonomy";
import { Effort } from "../src/effort";

describe("classifyModel", () => {
	test.each([
		// Muse Glimmer: size (`30b`) and quant (`3.0bpw-uncensored`) suffixes are
		// not versions, and local builds drop the `muse-` prefix; the bare
		// `glimmer` token and Ollama's `glimmer:30b` still name the lineage.
		// `muse-glimmer-1.5` is the real 1.5 release and parses its version.
		["ollama", "muse-glimmer-30b", { class: "meta", family: "muse-glimmer" }],
		["ollama", "glimmer", { class: "meta", family: "muse-glimmer" }],
		["ollama", "glimmer:30b", { class: "meta", family: "muse-glimmer" }],
		["ollama", "muse-glimmer-1.5", { class: "meta", family: "muse-glimmer", revision: "1.5.0" }],
		["lmstudio", "glimmer-3.0bpw-uncensored", { class: "meta", family: "muse-glimmer" }],
		// Anthropic dashed revisions extract as dotted triples, also under aggregator namespaces.
		["anthropic", "claude-opus-4-6", { class: "anthropic", family: "opus", revision: "4.6.0" }],
		["openrouter", "anthropic/claude-opus-4-6", { class: "anthropic", family: "opus", revision: "4.6.0" }],
		// The class namespace does not compete with the product family.
		["litellm", "mistral.mixtral-8x7b-instruct-v0:1", { class: "mistral", family: "mixtral" }],
		["litellm", "mistral.mistral-large-2402-v1:0", { class: "mistral", family: "mistral" }],
		// Hosts that drop the dot: two lone digits are major and minor.
		["venice", "claude-opus-45", { class: "anthropic", family: "opus", revision: "4.5.0" }],
		["venice", "openai-gpt-52-codex", { class: "openai", family: "codex", revision: "5.2.0" }],
		["venice", "openai-gpt-62-astra", { class: "openai", revision: "6.2.0" }],
		["azure", "gpt-35-turbo", { class: "openai", family: "gpt", revision: "3.5.0" }],
		["openai", "gpt-5.5", { class: "openai", family: "gpt", revision: "5.5.0" }],
		// Bare o-series names carry no revision.
		["openai", "o3", { class: "openai", family: "o-series" }],
		["openai", "o3-mini", { class: "openai", family: "o-series", revision: "3.0.0" }],
		// Reviewed DeepSeek Flash aliases resolve to V4.1 on declared providers only.
		[
			"deepseek",
			"deepseek-flash",
			{ class: "deepseek", family: "flash", revision: "4.1.0", logicalId: "deepseek-v4.1-flash-1017" },
		],
		["opencode-go", "deepseek-flash", { class: "deepseek", family: "flash", revision: "4.1.0" }],
		["custom", "deepseek-flash", { class: "deepseek", family: "flash" }],
		["deepseek", "deepseek-r1", { class: "deepseek", family: "r1" }],
		// Bounded matchers are prefix-anchored, so `zai-glm-*` needs its own rule.
		["mistral", "zai-glm-5-2", { class: "glm", revision: "5.2.0" }],
		["cerebras", "zai-glm-4.7", { class: "glm", revision: "4.7.0" }],
		// Databricks serving endpoints prefix the vendor id; `bounded "claude"` alone misses them.
		["databricks", "databricks-claude-opus-5-5", { class: "anthropic", family: "opus", revision: "5.5.0" }],
		// Bare K3 SKUs and provider-qualified selectors retain Kimi K3 identity.
		["", "k3", { class: "kimi", family: "k3" }],
		["", "kimi-coding/K3-256K", { class: "kimi", family: "k3" }],
		["kimi-code", "k3-256k", { class: "kimi", family: "k3" }],
		["kimi-coding", "K3", { class: "kimi", family: "k3" }],
		["moonshot", "kimi-k3", { class: "kimi", family: "k3" }],
		["", "k3.1-pro", { class: "kimi", family: "k3", revision: "3.1.0" }],
		["kimi-code", "k3.1-pro-highspeed", { class: "kimi", family: "k3", revision: "3.1.0" }],
		["", "k3.2-flash", { class: "kimi", family: "k3", revision: "3.2.0" }],
		// Reviewed Bonsai basenames and quantized namespaces keep their Qwen generation.
		["custom-local", "Bonsai-27B", { class: "qwen", revision: "3.6.0" }],
		["custom-local", "PrismML/Ternary-Bonsai-27B-q2_0", { class: "qwen", revision: "3.6.0" }],
		["custom-local", "local/prefix-Ternary-BONSAI-2-27B-Q5_K_S.gguf", { class: "qwen", revision: "3.8.0" }],
		// AWS Converse ids bury the vendor in dots.
		["amazon-bedrock", "us.xai.grok-4.6", { class: "xai", family: "grok", revision: "4.6.0" }],
		["amazon-bedrock", "xai.grok-4.6", { class: "xai", family: "grok", revision: "4.6.0" }],
		// SambaNova serves `Meta-Llama-*` with no namespace segment.
		["sambanova", "Meta-Llama-3.3-70B-Instruct", { class: "meta", family: "llama" }],
	])("%s %s", (provider, model, expected) => {
		expect(classifyModel(provider, model)).toEqual(expected);
	});

	test.each([
		// DeepSeek V4 revisions ignore suffixes.
		["opencode-zen", "deepseek-v4-flash-free", { class: "deepseek", family: "flash", revision: "4.0.0" }],
		["openrouter", "deepseek/deepseek-v4-flash-0731", { class: "deepseek", family: "flash", revision: "4.0.0" }],
		["cline-pass", "deepseek-v4.1-flash", { class: "deepseek", family: "flash", revision: "4.1.0" }],
		["openai", "gpt-oss-120b", { class: "gpt-oss" }],
		["vercel-ai-gateway", "glm-4.6-thinking", { class: "glm", thinkingVariant: true, logicalId: "glm-4.6" }],
		// Daybreak overrides pin class/revision.
		["openai", "daybreak-blue-latest", { class: "unknown", revision: "5.6.0" }],
		["openai", "gpt-daybreak-blue-latest", { class: "openai", revision: "5.6.0" }],
		// A provider-specific override beats provider-agnostic classification.
		["kilo", "qwq-32b", { class: "qwen", logicalId: "qwen/qwq-32b" }],
	])("%s %s (partial)", (provider, model, expected) => {
		expect(classifyModel(provider, model)).toMatchObject(expected);
	});

	test.each([
		["test", "anthropicology"],
		["test", "deepseeker"],
		// K3 identity does not absorb adjacent bare names.
		["", "k30"],
		["", "k3-custom"],
		["", "k3anthropic"],
		["", "k3-256kb"],
		["", "k3-256k-custom"],
		["", "kimi-code/k3-256kb"],
		// Bonsai override globs do not absorb adjacent model sizes.
		["llama.cpp", "bonsai-270b"],
		["llama.cpp", "ternary-bonsai-270b-q4_k_m.gguf"],
		["llama.cpp", "namespace/bonsai-7b"],
	])("%s %s stays unknown", (provider, model) => {
		expect(classifyModel(provider, model)).toEqual({ class: "unknown" });
	});

	test("only ties at the strongest class rank are ambiguous", () => {
		// A lenient lookup that swallowed a tie must not mask the strict error.
		expect(classifyModel("test", "OpenAI/Cohere/foo", { lenient: true })).toEqual({ class: "unknown" });
		expect(() => classifyModel("test", "OpenAI/Cohere/foo")).toThrow(
			"ambiguous class for `openai/cohere/foo`: `cohere` and `openai` tie",
		);
		expect(classifyModel("test", "OpenAI/Cohere/claude-foo").class).toBe("anthropic");
	});

	test("effort suffix collapses with except-bare-prefix gate", () => {
		// qwen3.6-max is a product SKU: the -max suffix carries except-bare-prefix="qwen".
		const qwen = classifyModel("alibaba-token-plan", "qwen3.6-max");
		expect(qwen.class).toBe("qwen");
		expect(qwen.effort).toBeUndefined();
	});
});

describe("collapse and variant vocabulary", () => {
	test("routing and billing variant suffixes strip to the base", () => {
		expect(routingVariantPlain("openai-codex", "gpt-5.6-luna-wm")).toBe("gpt-5.6-luna");
		expect(routingVariantPlain("openai", "gpt-5.6-luna-wm")).toBeUndefined();
		expect(billingVariantPlain("gpt-5.5-pro-free")).toBe("gpt-5.5-pro");
		expect(billingVariantPlain("-free")).toBeUndefined();
	});

	test("frontier-fold markers strip after either separator; other reference-only markers stay", () => {
		expect(frontierMarkerPlain("qwen4-35b-a3b:tee")).toBe("qwen4-35b-a3b");
		expect(frontierMarkerPlain("Qwen3.8-27B-TEE")).toBe("Qwen3.8-27B");
		expect(frontierMarkerPlain("deepseek-v4.1-flash-1017-maas")).toBe("deepseek-v4.1-flash-1017");
		expect(frontierMarkerPlain("sonar-pro-search")).toBeUndefined();
		expect(frontierMarkerPlain("guarantee")).toBeUndefined();
		expect(frontierMarkerPlain("-tee")).toBeUndefined();
	});

	test("collapse assigns effort tier from the declared suffix", () => {
		expect(collapseVariantId("openai", "gpt-5.2-codex-xhigh")).toEqual({
			logicalId: "gpt-5.2-codex",
			effort: Effort.XHigh,
			thinkingVariant: false,
		});
	});
});

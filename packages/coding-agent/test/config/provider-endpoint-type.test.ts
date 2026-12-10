import { describe, expect, test } from "bun:test";
import { closestEndpointType } from "@oh-my-pi/pi-coding-agent/config/provider-endpoint-type";

describe("closestEndpointType", () => {
	test.each([
		["aphrodite", "vllm"], // declared alias
		["TRT-LLM", "tensorrt-llm"], // alias, up to case and punctuation
		["vLLM", "vllm"], // same spelling up to case
		["llama_cpp", "llama.cpp"], // same spelling up to punctuation
		["vllm-nightly", "vllm"], // name starting with a type
		["acme-sglang", "sglang"], // name ending with a type
		["mlx", "mlx-lm"], // abbreviation of exactly one type
		["sgalng", "sglang"], // typo within two edits of exactly one type
	])("maps %s to %s", (value, expected) => {
		expect(closestEndpointType(value)).toBe(expected);
	});

	test.each([
		["tgi"], // nothing close
		["ollama-vllm"], // carries two different types
		["lm"], // too short to abbreviate one type
	])("leaves %s unmapped", value => {
		expect(closestEndpointType(value)).toBeUndefined();
	});
});

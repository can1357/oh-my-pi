import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import {
	CallableLlmBackend,
	resetHostLlmBackendForTests,
	setHostLlmBackend,
} from "@oh-my-pi/pi-mnemopi/core/llm-backends";
import {
	buildHostPrompt,
	callRemoteLlm,
	chunkMemoriesByBudget,
	cleanOutput,
	complete,
	llmAvailable,
	summarizeMemories,
} from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { environment, owned } from "./helpers/Umnemopi1";

const REMOTE_ENV = { MNEMOPI_LLM_ENABLED: "true", MNEMOPI_LLM_BASE_URL: "http://remote.test/v1" };
afterEach(resetHostLlmBackendForTests);
registerMockApi();

describe("local LLM", () => {
	it("sends the configured model and bearer token to the remote endpoint", async () => {
		using _env = environment({ ...REMOTE_ENV, MNEMOPI_LLM_API_KEY: "sk-test", MNEMOPI_LLM_MODEL: "test-model" });
		const fetchMock: FetchImpl = async (url, init) => {
			expect(String(url)).toBe(`${REMOTE_ENV.MNEMOPI_LLM_BASE_URL}/chat/completions`);
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-test");
			expect(JSON.parse(String(init?.body))).toMatchObject({ model: "test-model", temperature: 0.2 });
			return Response.json({ choices: [{ message: { content: "Remote summary." } }] });
		};
		expect(llmAvailable()).toBe(true);
		expect(await callRemoteLlm("Test prompt", 0.2, { fetch: fetchMock })).toBe("Remote summary.");
	});

	it("strips leading reasoning blocks but preserves markup in the summary", async () => {
		using _env = environment({ ...REMOTE_ENV, MNEMOPI_HOST_LLM_ENABLED: "false" });
		const summary = "The XML tag is <think>keep</think>";
		const content = `<think>private reasoning</think>\n${summary}`;
		const fetchMock: FetchImpl = async () => Response.json({ choices: [{ message: { content } }] });
		expect(await summarizeMemories(["Memory about XML markup"], "", { fetch: fetchMock })).toBe(summary);
		expect(cleanOutput(summary)).toBe(summary);
	});

	it("does not fall through to remote after selecting an enabled host", async () => {
		using _env = environment({ ...REMOTE_ENV, MNEMOPI_HOST_LLM_ENABLED: "true" });
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls++;
			return Response.json({ choices: [{ message: { content: "Remote summary." } }] });
		};
		for (const result of ["Host summary.", null]) {
			setHostLlmBackend(new CallableLlmBackend("host", () => result));
			expect(await summarizeMemories(["Memory one"], "", { fetch: fetchMock })).toBe(result);
		}
		expect(calls).toBe(0);
	});

	it("fails the whole summary when a required chunk fails, but keeps the first success by default", async () => {
		using _env = environment({ MNEMOPI_HOST_LLM_ENABLED: "true", MNEMOPI_HOST_LLM_N_CTX: "512" });
		const memories = ["a".repeat(600), "b".repeat(600)];
		const answers = (): Array<string | null> => ["first chunk summary", null];
		let queue = answers();
		setHostLlmBackend(new CallableLlmBackend("host", () => queue.shift() ?? null));
		expect(chunkMemoriesByBudget(memories).length).toBe(2);
		expect(await summarizeMemories(memories, "")).toBe("first chunk summary");
		queue = answers();
		expect(await summarizeMemories(memories, "", { requireAll: true })).toBeNull();
	});

	it("substitutes the source and memories into the host sleep prompt", () => {
		using _env = environment({ MNEMOPI_SLEEP_PROMPT: "Write in German. Source={source}. Memories:\n{memories}" });
		expect(buildHostPrompt(["User prefers tea"], "profile")).toBe(
			"Write in German. Source=profile. Memories:\n- User prefers tea",
		);
	});

	it("uses the host chunk budget only when the host will handle the call", () => {
		using _env = environment({
			...REMOTE_ENV,
			MNEMOPI_HOST_LLM_ENABLED: "true",
			MNEMOPI_HOST_LLM_N_CTX: "32000",
			MNEMOPI_LLM_N_CTX: "2048",
		});
		const memories = ["x".repeat(10_000)];
		setHostLlmBackend(new CallableLlmBackend("host", () => "x"));
		expect(chunkMemoriesByBudget(memories)).toHaveLength(1);
		resetHostLlmBackendForTests();
		expect(chunkMemoriesByBudget(memories)).toEqual([]);
	});

	it.each([
		["completion function", "fn:hello:2048"],
		["pi-ai model", "model summary"],
		["disabled", null],
	] as const)("scopes LLM routing to the instance: %s", async (mode, expected) => {
		using _env = environment(REMOTE_ENV);
		using memory = owned(
			new Mnemopi({
				dbPath: ":memory:",
				llm:
					mode === "pi-ai model"
						? createMockModel({ handler: () => ({ content: ["model summary"] }) })
						: mode === "disabled"
							? false
							: (prompt, options) => `fn:${prompt}:${options?.maxTokens ?? 0}`,
			}),
		);
		let fetchCalls = 0;
		const fetchMock: FetchImpl = async () => {
			fetchCalls++;
			throw new Error("remote should not be called");
		};
		expect(
			await withMnemopiRuntimeOptions(memory.runtimeOptions, () => complete("hello", 0.3, { fetch: fetchMock })),
		).toBe(expected);
		expect(fetchCalls).toBe(0);
	});
});

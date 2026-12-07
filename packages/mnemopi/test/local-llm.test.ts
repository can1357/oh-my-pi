import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { resetHostLlmBackendForTests } from "@oh-my-pi/pi-mnemopi/core/llm-backends";
import { callRemoteLlm, llmAvailable } from "@oh-my-pi/pi-mnemopi/core/local-llm";
import { environment } from "./helpers/Umnemopi1";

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
});

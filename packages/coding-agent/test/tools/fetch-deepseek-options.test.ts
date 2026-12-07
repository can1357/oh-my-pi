import { afterEach, beforeEach, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { remoteReaderOptions } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { restoreEnvValue } from "../helpers/settings-test-state";

const envKeys = [
	"DEEPSEEK_TOOLS_BASE_URL",
	"DEEPSEEK_TOOLS_API_KEY",
	"DEEPSEEK_API_KEY",
	"PARALLEL_API_KEY",
	"FIRECRAWL_API_KEY",
	"JINA_API_KEY",
] as const;
let savedEnv: (string | undefined)[];

beforeEach(() => {
	savedEnv = envKeys.map(key => process.env[key]);
	for (const key of envKeys) restoreEnvValue(key, undefined);
	process.env.JINA_API_KEY = "fallback-key";
});
afterEach(() => envKeys.forEach((key, index) => restoreEnvValue(key, savedEnv[index])));

const options = () =>
	remoteReaderOptions(Settings.isolated({ "providers.fetch": "deepseek", "providers.webKeyless": false }));
const jina = { kind: "jina", apiKey: "fallback-key" } as const;

it("prefers the gateway reader with its own credential", async () => {
	process.env.DEEPSEEK_TOOLS_BASE_URL = "https://gateway.example.org/deepseek/";
	process.env.DEEPSEEK_TOOLS_API_KEY = "gateway-key";
	process.env.DEEPSEEK_API_KEY = "official-key";
	const result = await options();
	expect(result.remote).toEqual([
		{ kind: "deepseek", apiKey: "gateway-key", baseUrl: "https://gateway.example.org/deepseek/v1" },
		jina,
	]);
	expect(result.preferRemote).toBe(true);
});

it("prefers the official reader when only the official credential is set", async () => {
	process.env.DEEPSEEK_API_KEY = "official-key";
	const result = await options();
	expect(result.remote).toEqual([
		{ kind: "deepseek", apiKey: "official-key", baseUrl: "https://api.deepseek.com/v1" },
		jina,
	]);
	expect(result.preferRemote).toBe(true);
});

it("reports the missing DeepSeek credential and preserves the remote fallback", async () => {
	const result = await options();
	expect(result.remote).toEqual([jina]);
	expect(result.preferRemote).toBe(true);
	expect(result.warning).toContain("DEEPSEEK_API_KEY");
});

it("reports a malformed gateway without using the official credential", async () => {
	process.env.DEEPSEEK_TOOLS_BASE_URL = "https://gateway.example.org?tenant=example";
	process.env.DEEPSEEK_TOOLS_API_KEY = "gateway-key";
	process.env.DEEPSEEK_API_KEY = "official-key";
	const result = await options();
	expect(result.remote).toEqual([jina]);
	expect(result.warning).toContain("query strings and fragments");
});

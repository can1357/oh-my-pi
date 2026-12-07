import { expect, test } from "bun:test";
import { shouldEnableAppendOnlyContext } from "@oh-my-pi/pi-coding-agent/config/append-only-context-mode";

const proxy = { provider: "generic-proxy", baseUrl: "https://llm.example.com/v1" };

test("explicit mode overrides the inferred cache policy", () => {
	expect(shouldEnableAppendOnlyContext("on", proxy)).toBe(true);
	expect(shouldEnableAppendOnlyContext("off", { ...proxy, provider: "google" })).toBe(false);
});

test.each(["deepseek", "google", "google-vertex", "ollama-cloud", "llama.cpp"])(
	"enables append-only for %s even behind a public proxy",
	provider => expect(shouldEnableAppendOnlyContext("auto", { ...proxy, provider })).toBe(true),
);

test("allows a model opting into stored requests", () => {
	expect(shouldEnableAppendOnlyContext("auto", { ...proxy, compatConfig: { supportsStore: true } })).toBe(true);
	expect(shouldEnableAppendOnlyContext("auto", proxy)).toBe(false);
});

// Custom providers bypass the catalog allowlist (e.g. llama.cpp, #3033).
test.each([
	["http://localhost:8080/v1", true],
	["http://127.0.0.1:8000/v1", true],
	["http://[::1]:30000/v1", true],
	["http://192.168.1.42:11434", true],
	["http://10.0.0.5:11434", true],
	["http://172.16.0.3:11434", true],
	["http://172.31.0.3:11434", true],
	["http://172.15.0.1/v1", false],
	["http://172.32.0.1/v1", false],
	["http://gpu-box.local:11434", true],
	["http://localhost.:8000/v1", false],
	["http://mybox.local.:8000/v1", false],
	["https://token-plan-sgp.xiaomimimo.com/anthropic", true],
	["not a url", false],
])("infers append-only from the endpoint %s", (baseUrl, enabled) => {
	expect(shouldEnableAppendOnlyContext("auto", { ...proxy, baseUrl })).toBe(enabled);
});

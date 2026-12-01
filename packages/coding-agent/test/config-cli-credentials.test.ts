import { describe, expect, it } from "bun:test";
import { all, lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { getSettingDef } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "../src/config/settings-ui";
import { runConfig, runConfigJson, useTempAgentDir } from "./helpers/ucodingagen22";

describe("credential settings", () => {
	it("classifies credentials through one marker shared by the CLI and the settings panel", () => {
		// Credentials with no panel entry stay out of the panel entirely.
		for (const key of ["auth.broker.token", "searxng.token", "dev.autoqaPush.token"] as const) {
			expect(lookup(key)?.isCredential).toBe(true);
			expect(getSettingDef(createSettingsHost().entries, key)).toBeUndefined();
		}
		expect(lookup("searxng.basicPassword")?.isCredential).toBe(true);
		// UI-visible credentials render masked: there is no separate UI-only flag to drift.
		for (const key of ["hindsight.apiToken", "mnemopi.embeddingApiKey", "mnemopi.llmApiKey"] as const) {
			expect(lookup(key)?.isCredential).toBe(true);
			const def = getSettingDef(createSettingsHost().entries, key);
			expect(def?.type).toBe("text");
			expect(def && "secret" in def ? def.secret : undefined).toBe(true);
		}
		// Token-budget settings read like credentials by name but are plain values; the Hindsight URL is an endpoint.
		for (const key of [
			"compaction.thresholdTokens",
			"display.showTokenUsage",
			"autoResume",
			"hindsight.apiUrl",
		] as const) {
			expect(lookup(key)?.isCredential).toBe(false);
		}
		for (const setting of all()) if (setting.isCredential) expect(["string", "record"]).toContain(setting.type);
	});
});

/** Drives the real `config list` so both output branches are exercised, not just the classification. */
describe("config list output", () => {
	const SECRET = "credential-value-not-for-output";
	useTempAgentDir("@omp-config-credentials-");
	const set = (key: string, value: string) => runConfig({ action: "set", key, value, flags: { json: true } });
	const lists = async () => ({
		human: await runConfig({ action: "list", flags: {} }),
		raw: await runConfig({ action: "list", flags: { json: true } }),
	});

	it("masks a configured credential in text and omits its value in JSON", async () => {
		await set("searxng.token", SECRET);
		const { human, raw } = await lists();
		expect(human).toContain("searxng.token = ********");
		expect(human).not.toContain(SECRET);
		// A JSON consumer must not be able to write a stand-in back as the credential.
		expect(raw).not.toContain(SECRET);
		expect(raw).not.toContain("********");
		const entry = JSON.parse(raw)["searxng.token"];
		expect(entry).toMatchObject({ redacted: true });
		expect(entry).not.toHaveProperty("value");
	});

	it.each([
		// Redacting on classification alone would make a fresh install look fully configured.
		["unset", []],
		// The panel persists "" when a credential is cleared and renders that as unset.
		["cleared", [SECRET, ""]],
	])("does not report an %s credential as configured", async (_name, values) => {
		for (const value of values) await set("searxng.token", value);
		const { human, raw } = await lists();
		expect(human).not.toContain("searxng.token = ********");
		expect(JSON.parse(raw)["searxng.token"]).not.toHaveProperty("redacted");
	});

	it("leaves the Hindsight server URL readable beside its masked token", async () => {
		const url = "https://hindsight.example.test";
		await set("hindsight.apiUrl", url);
		await set("hindsight.apiToken", SECRET);
		const { human } = await lists();
		expect(human).toContain(`hindsight.apiUrl = ${url}`);
		expect(human).toContain("hindsight.apiToken = ********");
		expect(human).not.toContain(SECRET);
		const parsed = await runConfigJson<Record<string, unknown>>({ action: "list", flags: {} });
		expect(parsed["hindsight.apiUrl"]).toMatchObject({ value: url });
		expect(parsed["hindsight.apiToken"]).toMatchObject({ redacted: true });
	});
});

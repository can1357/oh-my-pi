import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { saveEnv } from "./helpers/t-coding-agen-41";

const ENV = ["OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN", "PI_USAGE_FETCH"] as const;

describe("usage.fetch", () => {
	let tempDir: TempDir;
	let restoreEnv: () => void;

	beforeEach(() => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-usage-fetch-");
		restoreEnv = saveEnv(ENV);
		for (const key of ENV) delete process.env[key];
	});

	afterEach(() => {
		restoreEnv();
		AgentStorage.close();
		tempDir.removeSync();
	});

	async function discover(config: string) {
		const agentDir = tempDir.join("agent");
		await Bun.write(path.join(agentDir, "config.yml"), config);
		const settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		return discoverAuthStorage(agentDir, { settings });
	}

	it("keeps the built-in usage providers by default", async () => {
		const storage = await discover("{}\n");
		expect(storage.usage.providerFor("anthropic")).toBeDefined();
	});

	it("registers no usage provider when usage.fetch is false", async () => {
		const storage = await discover("usage:\n  fetch: false\n");
		expect(storage.usage.providerFor("anthropic")).toBeUndefined();
		expect(storage.usage.providerFor("openai-codex")).toBeUndefined();
	});

	it("lets PI_USAGE_FETCH=0 turn fetching off", async () => {
		process.env.PI_USAGE_FETCH = "0";
		const storage = await discover("{}\n");
		expect(storage.usage.providerFor("anthropic")).toBeUndefined();
	});
});

import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { runCommitCommand } from "@oh-my-pi/pi-coding-agent/commit";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, setAgentDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const PROVIDER = "commit-extension-fixture";
const MODEL = "deepseek-v4-flash";
const SELECTOR = `${PROVIDER}/${MODEL}:high`;

let agentTmp: TempDir;
let tmp: TempDir;
let settingsState: SettingsTestState | undefined;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	// Extension registration uses local metadata; don't contact unrelated built-in catalogs.
	const refresh = ModelRegistry.prototype.refresh;
	vi.spyOn(ModelRegistry.prototype, "refresh").mockImplementation(function (this: ModelRegistry, _strategy, options) {
		return refresh.call(this, "offline", options);
	});
	const refreshProviders = ModelRegistry.prototype.refreshRuntimeProviders;
	vi.spyOn(ModelRegistry.prototype, "refreshRuntimeProviders").mockImplementation(function (this: ModelRegistry) {
		return refreshProviders.call(this, "offline");
	});
	tmp = await TempDir.create("@commit-extension-provider-");
	agentTmp = await TempDir.create("@commit-extension-provider-agent-");
	setProjectDir(tmp.path());
	setAgentDir(agentTmp.path());

	const extensionPath = tmp.join("provider.ts");
	await Bun.write(
		extensionPath,
		`export default function (pi) {
	pi.registerProvider("${PROVIDER}", {
		baseUrl: "https://example.invalid/v1",
		apiKey: "fixture-key",
		api: "openai-completions",
		models: [{
			id: "${MODEL}",
			name: "DeepSeek V4 Flash",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 384000,
		}],
	});
}
`,
	);
	await Bun.write(
		path.join(getProjectAgentDir(tmp.path()), "settings.json"),
		JSON.stringify({
			extensions: [extensionPath],
			modelRoles: { commit: SELECTOR },
		}),
	);

	await $`git init --initial-branch=main`.cwd(tmp.path()).quiet();
	await $`git add -A`.cwd(tmp.path()).quiet();
	await $`git -c user.name=Fixture -c user.email=fixture@example.invalid commit -m baseline`.cwd(tmp.path()).quiet();

	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(async () => {
	restoreSettingsTestState(settingsState);
	settingsState = undefined;
	// The command opened `agent.db` (settings) and the shared `models.db` cache under
	// agentTmp; Windows cannot delete open databases.
	AgentStorage.close();
	closeModelCache();
	await tmp.remove();
	await agentTmp.remove();
});

describe.serial("commit extension provider resolution", () => {
	const options = { push: false, dryRun: true, noChangelog: true };

	test("agentic commit resolves the explicit extension model before checking for staged changes", async () => {
		const writes = vi.spyOn(process.stdout, "write");
		await expect(runCommitCommand({ ...options, model: SELECTOR })).resolves.toEqual({ usedFallback: false });
		expect(writes.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain("DeepSeek V4 Flash");
	}, 15_000);

	test("legacy commit exits without inference when nothing is staged", async () => {
		await expect(runCommitCommand({ ...options, legacy: true })).resolves.toEqual({ usedFallback: false });
	});
});

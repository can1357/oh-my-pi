import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { clearConfigValueCache, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { TempDir } from "@oh-my-pi/pi-utils";
import { runBun } from "./helpers/Ucodingagen30";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/**
 * `omp models ls/find` reads model metadata only: a `!command` API key must not run
 * while listing, yet request-time resolution of the same value still executes it (#18438).
 */
describe("omp models command-backed credentials", () => {
	afterEach(() => clearConfigValueCache());

	it("lists configured providers without executing their !command API keys", async () => {
		using dir = TempDir.createSync("@models-command-key-");
		const sentinel = dir.join("sentinel");
		const touch = `!touch ${JSON.stringify(sentinel)}`;
		await Bun.write(dir.join("agent/models.yml"), `providers:\n  openai:\n    apiKey: ${JSON.stringify(touch)}\n`);

		const result = await runBun([cliEntry, "models", "--json", "--no-extensions"], dir.path(), {
			...process.env,
			PI_CODING_AGENT_DIR: dir.join("agent"),
			PI_TEST_RUNTIME: "1",
			OPENAI_API_KEY: undefined,
		});

		expect(result.exitCode, result.stderr).toBe(0);
		const { models } = JSON.parse(result.stdout) as { models: { provider: string }[] };
		expect(models.some(model => model.provider === "openai")).toBe(true);
		expect(await Bun.file(sentinel).exists()).toBe(false);

		expect(await resolveConfigValue(touch)).toBeUndefined();
		expect(await Bun.file(sentinel).exists()).toBe(true);
	}, 60_000);
});

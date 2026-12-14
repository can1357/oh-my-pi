/**
 * Regression: the JSON → YAML migration publishes `models.yml` (which can carry inline API keys)
 * owner-only, and never leaves a truncated file the next load would treat as already migrated.
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ConfigFile } from "@oh-my-pi/pi-coding-agent/config/config-file";
import { getModelsConfigSchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema-bundle";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const API_KEY = "sk-live-secret";

describe("ConfigFile JSON → YAML migration", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
	});

	function legacyModelsDir() {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-config-migrate-"));
		tempDirs.push(dir);
		const legacy = JSON.stringify({ providers: { acme: { baseUrl: "https://api.acme.test/v1", apiKey: API_KEY } } });
		fs.writeFileSync(path.join(dir, "models.json"), legacy, { encoding: "utf-8", mode: 0o600 });
		const ymlPath = path.join(dir, "models.yml");
		return { ymlPath, load: () => new ConfigFile<unknown>("models", getModelsConfigSchema(), ymlPath).tryLoad() };
	}

	test("publishes the migrated config readable only by its owner", () => {
		const { ymlPath, load } = legacyModelsDir();
		expect(load().status).toBe("ok");
		if (process.platform !== "win32") expect(fs.statSync(ymlPath).mode & 0o777).toBe(0o600);
		expect(fs.readFileSync(ymlPath, "utf-8")).toContain(API_KEY);
	});

	test("a write that dies midway leaves no config behind, so the next load retries", () => {
		const { ymlPath, load } = legacyModelsDir();
		// The leading bytes reach the target, then the write fails.
		vi.spyOn(fs, "writeFileSync").mockImplementation((target: fs.PathOrFileDescriptor, data: unknown) => {
			const partial = String(data).slice(0, 8);
			if (typeof target === "number") fs.writeSync(target, partial);
			else fs.appendFileSync(target, partial);
			throw new Error("simulated interrupted write");
		});
		load();
		vi.restoreAllMocks();
		expect(fs.existsSync(ymlPath)).toBe(false);

		expect(load().status).toBe("ok");
		expect(fs.readFileSync(ymlPath, "utf-8")).toContain(API_KEY);
	});
});

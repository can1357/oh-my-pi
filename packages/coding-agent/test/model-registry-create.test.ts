import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { ConfigFile } from "@oh-my-pi/pi-coding-agent/config/config-file";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ModelsConfigSchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { useRegistryFixture } from "./helpers/t-model-3";

describe("legacy models.json migration", () => {
	const fx = useRegistryFixture("model-registry-create-");

	test("the ModelRegistry constructor migrates legacy models.json → models.yml", async () => {
		const yml = fx.dir.join("models.yml");
		await Bun.write(fx.dir.join("models.json"), JSON.stringify({ models: [] }));
		expect(fs.existsSync(yml)).toBe(false);

		new ModelRegistry(fx.auth, yml, { cacheDbPath: ":memory:" });
		expect(fs.existsSync(yml)).toBe(true);
	});

	test("ConfigFile migrates commented legacy JSON once; a second load is a no-op", async () => {
		const yml = fx.dir.join("models.yml");
		await Bun.write(fx.dir.join("models.json"), `{\n// line comment\n"providers": { /* block comment */ }\n}`);

		const cf = new ConfigFile("models", ModelsConfigSchema, yml);
		expect(cf.tryLoad().status).toBe("ok");
		const migratedAt = fs.statSync(yml).mtimeMs;
		cf.invalidate();
		cf.tryLoad();
		expect(fs.statSync(yml).mtimeMs).toBe(migratedAt);
	});
});

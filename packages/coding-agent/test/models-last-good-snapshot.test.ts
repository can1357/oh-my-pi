import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { renderProviderModels } from "@oh-my-pi/pi-coding-agent/cli/models-cli";
import { ConfigFile, ConfigValidationError } from "@oh-my-pi/pi-coding-agent/config/config-file";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { TempDir } from "@oh-my-pi/pi-utils";

function providerConfig(name: string, extra: string): string {
	return `providers:
  ${name}:
    baseUrl: http://localhost:8000/v1
    api: openai-completions
${extra}
    models:
      - id: ${name}-model
        name: ${name} model
        input: [text]
        contextWindow: 8192
        maxTokens: 4096
`;
}

test("an in-process reload retains keyless and override state from the last-good snapshot", async () => {
	const tmp = TempDir.createSync("@last-good-snapshot-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	try {
		fs.writeFileSync(modelsPath, providerConfig("keyless", "    auth: none"));
		const registry = new ModelRegistry(auth, modelsPath);
		expect(registry.getAvailable().some(model => model.provider === "keyless")).toBe(true);

		fs.writeFileSync(modelsPath, "providers: [invalid");
		await registry.refresh("offline");
		expect(registry.isUsingLastGoodConfig()).toBe(true);
		expect(registry.getAvailable().some(model => model.provider === "keyless")).toBe(true);

		// A second failed reload must still see the intact snapshot.
		await registry.refresh("offline");
		expect(registry.getAvailable().some(model => model.provider === "keyless")).toBe(true);
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("an in-process reload re-installs config credentials from the last-good snapshot", async () => {
	const tmp = TempDir.createSync("@last-good-credentials-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	try {
		fs.writeFileSync(modelsPath, providerConfig("keyed", "    apiKey: literal-test-key"));
		const registry = new ModelRegistry(auth, modelsPath);
		const [model] = registry.getAvailable().filter(candidate => candidate.provider === "keyed");
		expect(model).toBeDefined();

		fs.writeFileSync(modelsPath, "providers: [invalid");
		await registry.refresh("offline");
		expect(registry.isUsingLastGoodConfig()).toBe(true);
		expect(registry.hasConfiguredAuth(model!)).toBe(true);
		expect(registry.getAvailable().some(candidate => candidate.provider === "keyed")).toBe(true);
		expect(await registry.getApiKeyForProvider("keyed")).toBe("literal-test-key");
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("last-good sidecars are namespaced by the configured file", async () => {
	const tmp = TempDir.createSync("@last-good-namespace-");
	const auth = await AuthStorage.create(":memory:");
	const pathA = tmp.join("a.yml");
	const pathB = tmp.join("b.yml");
	try {
		fs.writeFileSync(pathA, providerConfig("alpha", "    auth: none"));
		fs.writeFileSync(pathB, providerConfig("beta", "    auth: none"));
		new ModelRegistry(auth, pathA);
		new ModelRegistry(auth, pathB);
		expect(fs.existsSync(tmp.join("a.last-good.yml"))).toBe(true);
		expect(fs.existsSync(tmp.join("b.last-good.yml"))).toBe(true);

		fs.writeFileSync(pathA, "providers: [invalid");
		const fresh = new ModelRegistry(auth, pathA);
		expect(fresh.isUsingLastGoodConfig()).toBe(true);
		expect(fresh.getAvailable().some(model => model.provider === "alpha")).toBe(true);
		expect(fresh.getAvailable().some(model => model.provider === "beta")).toBe(false);
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("a schema failure on a sequence element reports that element's line", async () => {
	const tmp = TempDir.createSync("@last-good-seq-line-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	try {
		fs.writeFileSync(
			modelsPath,
			`providers:
  broken:
    baseUrl: http://localhost:8000/v1
    api: openai-completions
    auth: none
    models:
      - id: ok-model
        name: OK
        input: [text]
        contextWindow: 8192
        maxTokens: 4096
      - null
`,
		);
		const registry = new ModelRegistry(auth, modelsPath);
		expect(registry.getError()).toBeDefined();
		expect(registry.getError()?.line).toBe(12);
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("repeated failed refreshes do not duplicate implicit discoverable providers", async () => {
	const tmp = await TempDir.create("@last-good-discoverable-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	try {
		await Bun.write(modelsPath, providerConfig("alpha", "    auth: none"));
		const registry = new ModelRegistry(auth, modelsPath);
		const initialProviders = registry.getDiscoverableProviders();
		expect(initialProviders.length).toBeGreaterThan(0);
		expect(new Set(initialProviders).size).toBe(initialProviders.length);

		await Bun.write(modelsPath, "providers: [invalid");
		await registry.refresh("offline");
		await registry.refresh("offline");

		expect(registry.isUsingLastGoodConfig()).toBe(true);
		const afterProviders = registry.getDiscoverableProviders();
		expect(afterProviders).toEqual(initialProviders);
		expect(new Set(afterProviders).size).toBe(afterProviders.length);
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("auxiliary validation failures report source coordinates", async () => {
	const tmp = await TempDir.create("@last-good-aux-coords-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	const customPath = tmp.join("custom.yml");
	try {
		// 1. Structurally valid models.yml with missing baseUrl (skipped entry path)
		await Bun.write(
			modelsPath,
			`providers:
  missing-url:
    api: openai-completions
    auth: none
    models:
      - id: broken-model
        name: Broken Model
`,
		);
		const registry = new ModelRegistry(auth, modelsPath);
		const error = registry.getError();
		expect(error?.filePath).toBe(modelsPath);
		expect(error?.line).toBe(2);

		const stdout: string[] = [];
		const out = spyOn(process.stdout, "write").mockImplementation(chunk => {
			stdout.push(String(chunk));
			return true;
		});
		try {
			renderProviderModels(registry, "ls", "missing-url", false);
		} finally {
			out.mockRestore();
		}
		const firstLine =
			stdout
				.join("")
				.replace(/\u001b\[[0-9;]*m/g, "")
				.split("\n")[0] ?? "";
		expect(firstLine).toContain(`at ${modelsPath}:2`);

		// 2. Second model missing api points to that model's line, not the provider or first model
		await Bun.write(
			modelsPath,
			`providers:
  no-model-api:
    baseUrl: http://localhost:8000/v1
    auth: none
    models:
      - id: ok-model
        api: openai-completions
      - id: bad-model
        name: Bad Model
`,
		);
		const modelRegistry2 = new ModelRegistry(auth, modelsPath);
		expect(modelRegistry2.getError()?.filePath).toBe(modelsPath);
		expect(modelRegistry2.getError()?.line).toBe(8);

		// 3. Throwing ConfigFile.withValidation with ConfigValidationError attaches filePath and line
		await Bun.write(customPath, "providers:\n  broken:\n    name: demo\n");
		const schema = type({ providers: { broken: { name: "string" } } });
		const configFile = new ConfigFile("custom-aux", schema, customPath).withValidation("demo", () => {
			throw new ConfigValidationError("invalid provider", ["providers", "broken"]);
		});
		const loaded = configFile.tryLoad();
		expect(loaded.status).toBe("error");
		if (loaded.status === "error") {
			expect(loaded.error.filePath).toBe(customPath);
			expect(loaded.error.line).toBe(2);
		}
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("skipped-entry loads do not overwrite the last-good sidecar", async () => {
	const tmp = await TempDir.create("@last-good-skip-sidecar-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	const sidecarPath = tmp.join("models.last-good.yml");
	try {
		const validConfig = providerConfig("alpha", "    auth: none");
		await Bun.write(modelsPath, validConfig);
		const initial = new ModelRegistry(auth, modelsPath);
		expect(initial.getError()).toBeUndefined();
		expect(initial.getAvailable().some(model => model.provider === "alpha")).toBe(true);
		expect(await Bun.file(sidecarPath).text()).toBe(validConfig);

		// Schema-valid edit removing baseUrl triggers dropInvalidModelsConfigEntries
		await Bun.write(
			modelsPath,
			`providers:
  alpha:
    api: openai-completions
    auth: none
    models:
      - id: alpha-model
        name: alpha model
        input: [text]
        contextWindow: 8192
        maxTokens: 4096
`,
		);
		await initial.refresh("offline");
		expect(initial.getError()).toBeDefined();
		expect(await Bun.file(sidecarPath).text()).toBe(validConfig);

		// Subsequent syntax/schema failure on restart must still recover alpha from the clean sidecar
		await Bun.write(modelsPath, "providers: [invalid");
		const fresh = new ModelRegistry(auth, modelsPath);
		expect(fresh.isUsingLastGoodConfig()).toBe(true);
		expect(fresh.getAvailable().some(model => model.provider === "alpha")).toBe(true);

		// A sidecar with skipped entries must not be treated as a clean recovery
		await Bun.write(
			sidecarPath,
			`providers:
  alpha:
    api: openai-completions
    auth: none
    models:
      - id: alpha-model
        name: alpha model
`,
		);
		const degraded = new ModelRegistry(auth, modelsPath);
		expect(degraded.isUsingLastGoodConfig()).toBe(false);
		expect(degraded.getAvailable().some(model => model.provider === "alpha")).toBe(false);
	} finally {
		auth.close();
		await tmp.remove();
	}
});

test("restored sidecars seed the in-memory last-good snapshot", async () => {
	const tmp = await TempDir.create("@last-good-seed-memory-");
	const auth = await AuthStorage.create(":memory:");
	const modelsPath = tmp.join("models.yml");
	const sidecarPath = tmp.join("models.last-good.yml");
	try {
		await Bun.write(modelsPath, providerConfig("seeded", "    apiKey: seeded-test-key"));
		const writer = new ModelRegistry(auth, modelsPath);
		expect(writer.getAvailable().some(model => model.provider === "seeded")).toBe(true);

		// Break primary before creating a new registry that must restore from the sidecar
		await Bun.write(modelsPath, "providers: [invalid");
		const restored = new ModelRegistry(auth, modelsPath);
		expect(restored.isUsingLastGoodConfig()).toBe(true);
		expect(restored.getError()).toBeDefined();
		expect(restored.getAvailable().some(model => model.provider === "seeded")).toBe(true);

		// Remove the sidecar and refresh again with the primary still invalid
		await fs.promises.rm(sidecarPath);
		await restored.refresh("offline");
		expect(restored.isUsingLastGoodConfig()).toBe(true);
		expect(restored.getAvailable().some(model => model.provider === "seeded")).toBe(true);
		expect(await restored.getApiKeyForProvider("seeded")).toBe("seeded-test-key");

		// Even with a corrupted sidecar written back, the in-memory snapshot remains intact
		await Bun.write(sidecarPath, "providers: [corrupt");
		await restored.refresh("offline");
		expect(restored.isUsingLastGoodConfig()).toBe(true);
		expect(restored.getAvailable().some(model => model.provider === "seeded")).toBe(true);
	} finally {
		auth.close();
		await tmp.remove();
	}
});

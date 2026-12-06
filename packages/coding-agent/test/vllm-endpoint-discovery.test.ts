import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

const REMOTE_URL = "http://gpu-box.internal:8001/v1";
const VLLM_KEY = "vllm-secret";
const DEFAULT_MODELS_URL = "http://127.0.0.1:8000/v1/models";

/**
 * A vLLM login that names a remote endpoint must make discovery probe that endpoint with the
 * entered key as a bearer token. Records every /models request the registry sends.
 */
describe("vLLM discovery honours the endpoint stored at login", () => {
	const probes: Array<{ url: string; auth: string | undefined }> = [];

	/** Serves the remote endpoint's model list; any other URL is recorded and 404s, so nothing touches a real host. */
	const hermeticFetch: FetchImpl = (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		if (url.endsWith("/models")) {
			probes.push({ url, auth: new Headers(init?.headers).get("Authorization") ?? undefined });
		}
		if (url === `${REMOTE_URL}/models`) {
			return Promise.resolve(Response.json({ data: [{ id: "gpt-oss-20b", max_model_len: 32768 }] }));
		}
		return Promise.resolve(new Response(null, { status: 404 }));
	};

	const savedEnv = new Map<string, string | undefined>();
	beforeAll(() => {
		for (const key of ["VLLM_BASE_URL", "VLLM_API_KEY"] as const) {
			savedEnv.set(key, Bun.env[key]);
			delete Bun.env[key];
		}
	});
	afterAll(() => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	let tempDir = "";
	const storages: AuthStorage[] = [];
	beforeEach(() => {
		probes.length = 0;
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-vllm-discovery-"));
	});
	afterEach(() => {
		for (const storage of storages.splice(0)) storage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	test("discovery probes the stored endpoint with the entered key", async () => {
		const storage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		storages.push(storage);
		const answers = [REMOTE_URL, VLLM_KEY];
		await storage.oauth.login("vllm", {
			onAuth: () => {},
			onPrompt: async () => answers.shift() ?? "",
		});
		const registry = new ModelRegistry(storage, path.join(tempDir, "models.yml"), {
			cacheDbPath: path.join(tempDir, "models.db"),
			fetch: hermeticFetch,
		});
		await registry.refreshDiscoverableProviders(["vllm"], "online");

		expect(probes.map(probe => probe.url)).toContain(`${REMOTE_URL}/models`);
		expect(probes.find(probe => probe.url === `${REMOTE_URL}/models`)?.auth).toBe(`Bearer ${VLLM_KEY}`);
		expect(probes.map(probe => probe.url)).not.toContain(DEFAULT_MODELS_URL);
	});
});

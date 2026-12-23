import { expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import type { TranscriptionHandler } from "@oh-my-pi/pi-ai/transcription";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { runAuthGatewayCommand } from "../../src/cli/auth-gateway-cli";
import { ModelRegistry } from "../../src/config/model-registry";
import { resetSettingsForTest } from "../../src/config/settings";
import { saveEnv } from "../helpers/t-coding-agen-41";

const BEARER = "broker-transcribe-token";

test("auth-gateway serve transcribes through the hook its registry holds for the model's provider", async () => {
	using dir = TempDir.createSync("omp-gateway-serve-transcribe-");
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = new AuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set("openai", { type: "api_key", key: "sk-openai" });
	const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	const originalAgentDir = getAgentDir();
	const restoreEnv = saveEnv([
		"OMP_AUTH_BROKER_URL",
		"OMP_AUTH_BROKER_TOKEN",
		"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
		"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
		"PI_CODING_AGENT_DIR",
		"PI_CONFIG_FILES",
	]);
	process.env.OMP_AUTH_BROKER_URL = broker.url;
	process.env.OMP_AUTH_BROKER_TOKEN = BEARER;
	process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
	delete process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE;
	delete process.env.PI_CONFIG_FILES;
	setAgentDir(dir.join("agent"));
	resetSettingsForTest();

	const handler: TranscriptionHandler = async () => ({
		text: "Handled by the extension.",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	// Keeps the catalog offline and stands in for an extension's `registerProvider({ transcribe })`.
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	vi.spyOn(ModelRegistry.prototype, "getProviderTranscribe").mockImplementation(provider =>
		provider === "openai" ? handler : undefined,
	);
	const realFetch = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (url.hostname !== "127.0.0.1") throw new Error("transcription reached the built-in transport");
		return realFetch(input, init);
	}) as typeof fetch);
	const listening = Promise.withResolvers<string>();
	vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		const url = /auth-gateway listening on (\S+)/.exec(String(chunk))?.[1];
		if (url) listening.resolve(url);
		return true;
	});
	const serving = runAuthGatewayCommand({ action: "serve", flags: { bind: "127.0.0.1:0", noAuth: true } });
	serving.catch(listening.reject);
	try {
		const url = await listening.promise;
		const body = new FormData();
		body.set("model", "openai/whisper-1");
		body.set("file", new File([new Uint8Array([1, 2, 3])], "speech.wav", { type: "audio/wav" }));
		const response = await fetch(new URL("/v1/audio/transcriptions", url), { method: "POST", body });
		expect(await response.json()).toMatchObject({ text: "Handled by the extension." });
	} finally {
		process.emit("SIGTERM");
		await serving;
		vi.restoreAllMocks();
		resetSettingsForTest();
		setAgentDir(originalAgentDir);
		restoreEnv();
		await broker.close();
		storage.close();
		store.close();
	}
});

import { expect, test } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { restoreEnvValue } from "./helpers/settings-test-state";

test("surfaces a failed env-provider discovery after background startup", async () => {
	const url = "http://ollama.typo:11434";
	const oldUrl = Bun.env.OLLAMA_BASE_URL;
	const oldHost = Bun.env.OLLAMA_HOST;
	restoreEnvValue("OLLAMA_BASE_URL", url);
	restoreEnvValue("OLLAMA_HOST", undefined);
	try {
		await using kit = new LeanSessionKit("omp-endpoint-warning-", {
			keys: ["openai"],
			registry: (auth, modelsPath) =>
				new ModelRegistry(auth, modelsPath, {
					fetch: async () => {
						throw new Error("EHOSTUNREACH: connect failed");
					},
					cacheDbPath: ":memory:",
				}),
		});
		const session = await kit.start();
		const changed = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "config_warnings_changed") changed.resolve();
		});
		kit.modelRegistry.refreshInBackground();
		await changed.promise;

		const warning = session.configWarnings.find(entry => entry.includes("OLLAMA_BASE_URL"));
		expect(warning).toContain(url);
		expect(warning).toContain("EHOSTUNREACH");
	} finally {
		restoreEnvValue("OLLAMA_BASE_URL", oldUrl);
		restoreEnvValue("OLLAMA_HOST", oldHost);
	}
});

import { spyOn } from "bun:test";
import * as path from "node:path";
import * as buildModule from "@oh-my-pi/pi-catalog/build";
import { retainModelCacheConnection, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const tempDir = TempDir.createSync("model-registry-lazy-probe-");
const authStorage = await AuthStorage.create(":memory:");
// The registry sees the row seeded below only while one in-memory cache connection is held.
using _cache = retainModelCacheConnection(":memory:");
const cached = buildModule.buildModel({
	id: "cached-construction-probe",
	name: "Cached construction probe",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
});
writeModelCache("anthropic", Date.now(), [cached], true, "", ":memory:");
const buildSpy = spyOn(buildModule, "buildModel");
try {
	new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), { cacheDbPath: ":memory:" });
	process.stdout.write(JSON.stringify({ buildCalls: buildSpy.mock.calls.length }));
} finally {
	buildSpy.mockRestore();
	authStorage.close();
	await tempDir.remove().catch(() => {});
}

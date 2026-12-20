/**
 * A process for `gateway-exit-wait.test.ts`. Its built-in `openai` provider lists at a LiteLLM gateway
 * (`gateway: litellm`) whose list request never gets an answer: every request this process sends hangs until its
 * caller's own signal aborts it. One more exit-only callback records when it runs. Once the gateway has the list
 * request, the process quits through `postmortem.quit`, the end of a print run. argv[2] is a JSON `{ dir }`: the
 * process writes `quit.json` there as it quits, and `released.json` when the other callback runs.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../src/config/model-registry";
import { resolveConfigValue } from "../src/config/resolve-config-value";
import { AuthStorage } from "../src/session/auth-storage";
import { asGlobalFetch } from "./helpers/fetch-mock";

const GW = "https://gateway.example/v1";
const KEY_FIELD = "api" + "Key";

const { dir } = JSON.parse(process.argv[2] ?? "{}") as { dir: string };
const requests: string[] = [];
const listed = Promise.withResolvers<void>();
function hang(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	const url = input instanceof Request ? input.url : String(input);
	requests.push(url);
	if (url === `${GW}/models`) listed.resolve();
	const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
	const { promise, reject } = Promise.withResolvers<Response>();
	signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	return promise;
}
globalThis.fetch = asGlobalFetch(hang);

const modelsPath = path.join(dir, "models.json");
fs.writeFileSync(
	modelsPath,
	JSON.stringify({ providers: { openai: { baseUrl: GW, [KEY_FIELD]: "fixture-file-key", gateway: "litellm" } } }),
);
const auth = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
const registry = new ModelRegistry(auth, modelsPath, { fetch: hang, cacheDbPath: path.join(dir, "models.db") });
postmortem.register(
	"another-exit-callback",
	() => fs.writeFileSync(path.join(dir, "released.json"), JSON.stringify({ releasedAt: Date.now() })),
	{ exitOnly: true },
);
void registry.refreshProvider("openai", "online");
await listed.promise;
fs.writeFileSync(path.join(dir, "quit.json"), JSON.stringify({ quitAt: Date.now(), requests }));
await postmortem.quit(0);

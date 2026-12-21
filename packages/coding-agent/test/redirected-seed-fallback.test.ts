// Until an endpoint's list lands, a redirected provider offers its bundled models, judges included, as
// without this change. Once a list lands, the list decides.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const GATEWAY = "https://seed-gateway.example/v1";
const KEY_FIELD = "api" + "Key";
const CONFIGURED_KEY = "key-configured";
const RUNTIME_KEY = "key-runtime";
/** A bundled OpenAI judge: offered before any list lands, as on upstream main. */
const JUDGE = "gpt-6-luna-decisions";

let dir: string;
let auth: AuthStorage;

beforeEach(async () => {
	dir = path.join(os.tmpdir(), `redirected-seed-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	auth = await AuthStorage.create(":memory:");
});
afterEach(() => {
	auth.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

function writeModels(): string {
	const modelsPath = path.join(dir, "models.yml");
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({ providers: { openai: { baseUrl: GATEWAY, [KEY_FIELD]: CONFIGURED_KEY } } }),
	);
	return modelsPath;
}

const offline: FetchImpl = (async () => {
	throw new Error("offline");
}) as FetchImpl;

/** Answers the gateway's list with `ids`, and nothing else. */
function listing(ids: readonly string[]) {
	const asked: string[] = [];
	const fetch: FetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(String(input), init);
		const url = new URL(request.url);
		if (!url.pathname.endsWith("/models")) return new Response("not found", { status: 404 });
		asked.push(url.toString());
		return Response.json({ object: "list", data: ids.map(id => ({ id })) });
	}) as FetchImpl;
	return { fetch, asked };
}

function registry(modelsPath: string, fetch: FetchImpl): ModelRegistry {
	return new ModelRegistry(auth, modelsPath, { fetch, cacheDbPath: path.join(dir, "models.db") });
}

const judges = (models: ModelRegistry): string[] =>
	models
		.getAvailable("judge")
		.filter(model => model.provider === "openai")
		.map(model => model.id);

test("J-cold: a redirected provider with no list yet offers its bundled judge, as on main", () => {
	const models = registry(writeModels(), offline);
	expect(judges(models)).toContain(JUDGE);
});

test("J-runtime: under a runtime key, a provider with no list yet offers its bundled judge", async () => {
	const modelsPath = writeModels();
	// At startup under a runtime key, with nothing listed yet.
	auth.keys.setRuntime("openai", RUNTIME_KEY);
	expect(judges(registry(modelsPath, offline))).toContain(JUDGE);
	// Warm the catalog with a list that holds the judge, then switch the key back: the judge stays.
	const warm = listing(["gpt-4o", JUDGE]);
	await registry(modelsPath, warm.fetch).refreshProvider("openai", "online");
	expect(warm.asked.length).toBeGreaterThan(0);
	auth.keys.removeRuntime("openai");
	expect(judges(registry(modelsPath, offline))).toContain(JUDGE);
});

test("J-listed: once a list lands without the judge, it is not offered", async () => {
	const modelsPath = writeModels();
	const net = listing(["gpt-4o"]);
	const models = registry(modelsPath, net.fetch);
	await models.refreshProvider("openai", "online");
	// The control: the list was asked, and its own model is offered.
	expect(net.asked.length).toBeGreaterThan(0);
	expect(models.getAvailable().some(model => model.provider === "openai" && model.id === "gpt-4o")).toBe(true);
	expect(judges(models)).not.toContain(JUDGE);
});

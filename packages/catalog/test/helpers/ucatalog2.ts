import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, FetchImpl, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { compileCompatRules } from "../../scripts/compat-compiler";

export interface FetchCall {
	url: string;
	init?: RequestInit;
	authorization: string | null;
}

type Reply = ((url: string, init?: RequestInit) => unknown) | Record<string, unknown> | readonly unknown[];

/**
 * Fetch stub answering every request with `Response.json(reply)` (or `reply(url, init)`; a returned
 * `Response` is passed through). Records each request's url, init, and Authorization header.
 */
export function jsonFetch(reply: Reply) {
	const calls: FetchCall[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = String(input);
		calls.push({ url, init, authorization: new Headers(init?.headers).get("Authorization") });
		const body = typeof reply === "function" ? await reply(url, init) : reply;
		return body instanceof Response ? body : Response.json(body);
	};
	return { fetch, calls };
}

/** Fetch stub listing `data` as an OpenAI-style `/models` payload. */
export const listFetch = (data: readonly unknown[]) => jsonFetch({ data });

interface Discoverable<TApi extends Api> {
	fetchDynamicModels?: (signal?: AbortSignal) => Promise<readonly ModelSpec<TApi>[] | null>;
}

/** Runs discovery and returns the rows keyed by id. */
export async function discoverById<TApi extends Api>(
	options: Discoverable<TApi>,
): Promise<Map<string, ModelSpec<TApi>>> {
	const models = (await options.fetchDynamicModels?.()) ?? [];
	return new Map(models.map(model => [model.id, model]));
}

/** A zero-cost text spec with unknown limits; `overrides` supply what the test is about. */
export function spec<TApi extends Api>(
	api: TApi,
	provider: Provider,
	id: string,
	overrides: Partial<ModelSpec<TApi>> = {},
): ModelSpec<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...overrides,
	} as ModelSpec<TApi>;
}

/** Runs `body` with a fresh temp directory removed afterwards. */
export async function withTempDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-ucatalog2-"));
	try {
		return await body(dir);
	} finally {
		await removeWithRetries(dir);
	}
}

/** The compiled KDL rules for `provider`, with its seed rows served by `api` built into models. */
export async function compiledSeed(provider: string, api: Api) {
	const rules = await compileCompatRules(path.join(import.meta.dir, "../../src/compat/rules"));
	const entry = rules.providers[provider]!;
	const models = entry.seed!.models.filter(row => row.api === api).map(row => buildModel(row as ModelSpec));
	return { kindApis: entry.kindApis, models };
}

/** Snapshots `names` now and restores them after each test. */
export function restoreEnvAfterEach(...names: string[]): void {
	const saved = names.map(name => [name, Bun.env[name]] as const);
	afterEach(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	});
}

const VENDOR_ENDPOINT_VARIABLES = [
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
] as const;

/**
 * Neutralize the vendor address variables for the calling test file:
 * `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_FOUNDRY`,
 * `FOUNDRY_BASE_URL`, `CLAUDE_CODE_CLIENT_CERT` and `CLAUDE_CODE_CLIENT_KEY`.
 *
 * They move every request for a built-in OpenAI or Anthropic model, model
 * discovery's included, off its vendor's own address. A contributor running a
 * gateway, or running the suite from inside another agent, otherwise sees
 * tests that assert the vendors' own addresses fail on a clean checkout. Each
 * test starts with the variables deleted, and {@link restoreEnvAfterEach}
 * puts back the values they had when this was called.
 */
export function withOfficialVendorEndpoints(): void {
	restoreEnvAfterEach(...VENDOR_ENDPOINT_VARIABLES);
	beforeEach(() => {
		for (const name of VENDOR_ENDPOINT_VARIABLES) delete Bun.env[name];
	});
}

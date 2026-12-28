/**
 * Regression: issue #11820. A `models.yml` `discovery:` provider ships no static models, so prewalk
 * gave up at startup with `Model "…" not found` before online discovery ran. It now refreshes only the
 * provider named by the selector, then retries after that provider's discovery completes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgPrewalkEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const BASE_URL = "https://example.com/v1";
const UNRELATED_URL = "https://unrelated.example.com/v1";
const MODELS_YML = `providers:
  my-provider:
    baseUrl: ${BASE_URL}
    api: openai-completions
    apiKey: MY_API_KEY
    discovery:
      type: openai-models-list
  unrelated-provider:
    baseUrl: ${UNRELATED_URL}
    api: openai-completions
    auth: none
    discovery:
      type: openai-models-list
`;

describe("issue #11820 prewalk into a models.yml discovery provider target", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let requestedUrls: string[];

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-prewalk-discovery-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("my-provider", "test-provider-key");
		authStorage.keys.setRuntime("anthropic", "test-key");
		requestedUrls = [];
	});

	afterEach(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	/** Resolves session options against a registry whose discovery endpoints are mocked. */
	async function prewalkTarget(argv: string[], configure: (settings: Settings) => void = () => {}) {
		const modelsPath = tempDir.join("models.yml");
		await Bun.write(modelsPath, MODELS_YML);
		const fetch: FetchImpl = async input => {
			const url = String(input);
			requestedUrls.push(url);
			if (url === `${BASE_URL}/models`) return Response.json({ data: [{ id: "some-model" }] });
			if (url === `${UNRELATED_URL}/models`) return Response.json({ data: [{ id: "unrelated-model" }] });
			return new Response("not found", { status: 404 });
		};
		const settings = Settings.isolated();
		configure(settings);
		const options = await buildSessionOptions(
			parseArgs(argv),
			[],
			SessionManager.inMemory(),
			new ModelRegistry(authStorage, modelsPath, { fetch, cacheDbPath: ":memory:" }),
			settings,
		);
		const target = options.prewalk?.target;
		return target && `${target.provider}/${target.id}`;
	}

	const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5");
	test.each<[string, string[], (settings: Settings) => void, string | undefined, string[]]>([
		[
			"arms prewalk for the configured smol role after discovery",
			[],
			settings => {
				cfgPrewalkEnabled.set(settings, true);
				settings.setModelRole("smol", "my-provider/some-model");
			},
			"my-provider/some-model",
			[`${BASE_URL}/models`],
		],
		[
			"arms prewalk for an explicit --prewalk-into discovery selector",
			["--prewalk-into", "my-provider/some-model"],
			() => {},
			"my-provider/some-model",
			[`${BASE_URL}/models`],
		],
		[
			"checks an earlier discovery-backed fallback before a later static model",
			["--prewalk-into", "@default"],
			settings => settings.setModelRole("default", `my-provider/some-model,${sonnet.provider}/${sonnet.id}`),
			"my-provider/some-model",
			[`${BASE_URL}/models`],
		],
		[
			"continues discovery through ordered fallback providers",
			["--prewalk-into", "@default"],
			settings => settings.setModelRole("default", "my-provider/missing,unrelated-provider/unrelated-model"),
			"unrelated-provider/unrelated-model",
			[`${BASE_URL}/models`, `${UNRELATED_URL}/models`],
		],
		[
			"does not probe discovery providers for an unqualified missing target",
			["--prewalk-into", "definitely-missing-prewalk-target"],
			() => {},
			undefined,
			[],
		],
	])("%s", async (_label, argv, configure, target, probed) => {
		expect(await prewalkTarget(argv, configure)).toBe(target);
		expect([...new Set(requestedUrls)]).toEqual(probed);
	});
});

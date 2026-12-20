import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgPrewalkEnabled, cfgPrewalkInto } from "@oh-my-pi/pi-coding-agent/session/settings";

describe("prewalk startup degradation (#6064)", () => {
	const smol = "anthropic/claude-sonnet-4-5";
	const alternate = "openai/gpt-4o";
	const candidates = `${smol},${alternate}`;
	let tempDir: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;

	beforeAll(async () => {
		tempDir = await TempDir.create("omp-prewalk-");
		auth = await AuthStorage.create(":memory:");
		registry = new ModelRegistry(auth, tempDir.join("models.yml"), { cacheDbPath: ":memory:" });
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("openai", "test-key");
	});

	afterAll(async () => {
		auth.close();
		await tempDir.remove();
	});
	afterEach(() => vi.restoreAllMocks());

	function startup(settings: Settings, argv: string[] = []) {
		return buildSessionOptions(parseArgs(argv), [], SessionManager.inMemory(), registry, settings);
	}

	test("missing auth leaves prewalk unarmed instead of aborting startup", async () => {
		const settings = Settings.isolated();
		cfgPrewalkEnabled.set(settings, true);
		settings.setModelRole("smol", smol);
		// A real runner may have an API key in its .env.
		vi.spyOn(registry, "hasConfiguredAuth").mockReturnValue(false);
		expect((await startup(settings)).prewalk).toBeUndefined();
	});

	test.each([
		["default smol role", smol, undefined, [], false, "anthropic", "claude-sonnet-4-5"],
		["explicit prewalk.into", smol, alternate, [], false, "openai", "gpt-4o"],
		["CLI fallback candidates", smol, undefined, ["--prewalk-into", candidates], true, "openai", "gpt-4o"],
		["configured fallback role", candidates, undefined, [], true, "openai", "gpt-4o"],
		[
			"explicit prewalk on resume",
			smol,
			undefined,
			["--continue", "--prewalk"],
			false,
			"anthropic",
			"claude-sonnet-4-5",
		],
	] as const)("arms prewalk for %s", async (_name, role, into, argv, disableSmol, provider, id) => {
		const settings = Settings.isolated(disableSmol ? { disabledProviders: ["anthropic"] } : {});
		cfgPrewalkEnabled.set(settings, argv[0] !== "--prewalk-into");
		settings.setModelRole("smol", role);
		if (into) cfgPrewalkInto.set(settings, into);
		expect((await startup(settings, [...argv])).prewalk?.target).toMatchObject({ provider, id });
	});

	test.each(["--continue", "--resume=session.jsonl"])("does not implicitly re-arm prewalk on %s", async flag => {
		const settings = Settings.isolated();
		cfgPrewalkEnabled.set(settings, true);
		settings.setModelRole("smol", smol);
		expect((await startup(settings, [flag])).prewalk).toBeUndefined();
	});
});

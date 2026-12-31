import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { anthropicSlowModeLanes } from "@oh-my-pi/pi-coding-agent/session/anthropic-slow-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgProvidersAnthropicSlowMode } from "@oh-my-pi/pi-coding-agent/session/settings";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import { sessionModeRows } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/session-modes";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const LANE = "cred:slow-command-test";

describe("/slow", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
		anthropicSlowModeLanes.lane(LANE).reset();
	});

	function createSession(
		provider: string,
		api: Api,
		settings = Settings.isolated(),
		serviceTiers?: string[],
	): AgentSession {
		const tempDir = TempDir.createSync("slow-command-");
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => {
			authStorage.close();
			tempDir.removeSync();
		});
		const model = buildModel({
			id: "test-model",
			name: "test-model",
			api,
			provider,
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
			serviceTiers,
		});
		return new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
		});
	}

	async function slow(session: AgentSession, args: string): Promise<string> {
		const command = BUILTIN_MODE_SLASH_COMMANDS.find(spec => spec.name === "slow");
		if (!command?.handle) throw new Error("/slow is not registered");
		const outputs: string[] = [];
		const runtime = {
			session,
			settings: session.settings,
			output: async (text: string) => {
				outputs.push(text);
			},
		} as unknown as SlashCommandRuntime;
		await command.handle({ name: "slow", args, text: `/slow ${args}` }, runtime);
		return outputs.join("\n");
	}

	/** The `/session info` row that now carries slow-mode status. */
	function slowModeValue(session: AgentSession): string | undefined {
		return sessionModeRows(session).find(([label]) => label === "Slow mode")?.[1];
	}

	it("switches OpenAI models to the flex tier and leaves a priority tier alone on off", async () => {
		const session = createSession("openai", "openai-responses");

		await slow(session, "on");
		expect(session.serviceTierByFamily).toEqual({ openai: "flex" });
		expect(slowModeValue(session)).toBe("flex tier");

		await slow(session, "");
		expect(session.serviceTierByFamily).toEqual({});

		session.setServiceTierFamily("openai", "priority");
		await slow(session, "off");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
	});

	it("maps Anthropic on/off to slowMode auto/off and enters or stops an offered window", async () => {
		const session = createSession("anthropic", "anthropic-messages");
		const resetsAtSec = Math.floor(Date.now() / 1000) + 3_600;
		// Record an offer without taking it, as a declined auto-accept gate would.
		await anthropicSlowModeLanes.hooks({ canAutoAccept: () => false }).onFailure({
			lane: LANE,
			httpStatus: 429,
			overloaded: false,
			sentSlow: false,
			waitedMs: 0,
			attempts: 0,
			signal: {
				offer: "treatment",
				unifiedResetAtSec: resetsAtSec,
				unifiedLimitClaim: true,
				overageInUse: false,
			},
		});
		session.noteAnthropicSlowModeLane(LANE);
		const lane = anthropicSlowModeLanes.lane(LANE);
		expect(lane.isActive()).toBe(false);

		expect(await slow(session, "on")).toContain("continuing at low priority");
		expect(cfgProvidersAnthropicSlowMode.get(session.settings)).toBe("auto");
		expect(lane.activeResetsAtSec()).toBe(resetsAtSec);
		expect(slowModeValue(session)).not.toBe("off");

		await slow(session, "off");
		expect(cfgProvidersAnthropicSlowMode.get(session.settings)).toBe("off");
		expect(lane.isActive()).toBe(false);
		expect(session.serviceTierByFamily).toEqual({});
		expect(slowModeValue(session)).toBe("off");
	});

	it("reports models without a slow mode and leaves settings untouched", async () => {
		const session = createSession("mistral", "openai-completions");

		expect(await slow(session, "on")).toContain("no slow mode");
		expect(session.serviceTierByFamily).toEqual({});
		expect(cfgProvidersAnthropicSlowMode.get(session.settings)).toBe("off");
		expect(await slow(session, "sideways")).toContain("Usage: /slow");
		expect(await slow(session, "status")).toContain("Usage: /slow");
	});

	it("controls the flex tier of a custom Gemini model only when the model lists it", async () => {
		const flex = createSession("gateway", "google-generative-ai", undefined, ["flex", "priority"]);
		await slow(flex, "on");
		expect(flex.serviceTierByFamily).toEqual({ google: "flex" });
	});

	it.each([
		["google-vertex", "google-vertex", undefined],
		["gateway", "google-generative-ai", ["priority"]],
	] as const)(
		"cannot turn on for %s without flex, but off clears a flex tier set on another model",
		async (...row) => {
			const [provider, api, serviceTiers] = row;
			const session = createSession(provider, api, undefined, serviceTiers && [...serviceTiers]);
			expect(await slow(session, "on")).toContain("no slow mode");
			expect(session.serviceTierByFamily).toEqual({});

			session.setServiceTierFamily("google", "flex");
			expect(session.isSlowModeEnabled()).toBe(false);
			expect(slowModeValue(session)).toBe("off");
			expect(await slow(session, "off")).not.toContain("no slow mode");
			expect(session.serviceTierByFamily).toEqual({});
		},
	);

	it.each([
		["anthropic", "anthropic-messages", true, true, "global"],
		["mistral", "openai-completions", false, false, undefined],
		["openai", "openai-responses", true, false, "session"],
	] as const)(
		"reports slow mode for %s independently of other providers' settings",
		(provider, api, supported, enabled, scope) => {
			const settings = Settings.isolated({ "providers.anthropic.slowMode": "auto" });
			const session = createSession(provider, api, settings);
			expect(session.isSlowModeSupported()).toBe(supported);
			expect(session.isSlowModeEnabled()).toBe(enabled);
			expect(session.getSlowModeScope()).toBe(scope);
			if (!supported) {
				expect(session.setSlowMode(false)).toBe(false);
				expect(cfgProvidersAnthropicSlowMode.get(settings)).toBe("auto");
			}
		},
	);
});

import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** The Hide Secrets rule the system prompt renders (`system-prompt.md`). */
const SECRETS_RULE = "Secrets: pass `$$SEC<N>$$`";

afterEach(() => {
	vi.restoreAllMocks();
});

it("applies a Hide Secrets change as a forced head fold, like security.enabled", async () => {
	await using kit = new LeanSessionKit("pi-secrets-fold-", { keys: ["openai"] });
	const settings = Settings.isolated({});
	const session = await kit.start({ settings });
	const forced = session.forcedHeadSeq;
	expect(session.systemPrompt.join("\n")).toContain(SECRETS_RULE);

	cfgSecretsEnabled.set(settings, "off");
	// The settings listener is fire-and-forget (it re-keys the obfuscator, then folds) and exposes no
	// promise to await: poll its observable effect, bounded.
	const rendered = () => session.systemPrompt.join("\n").includes(SECRETS_RULE);
	for (let attempt = 0; attempt < 200 && rendered(); attempt++) await Bun.sleep(5);

	expect(session.forcedHeadSeq).toBeGreaterThan(forced);
	expect(session.systemPrompt.join("\n")).not.toContain(SECRETS_RULE);
});

it("sends the prompt for a Hide Secrets change made while the session was closed, even with a warm cache", async () => {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	/** Each request's system prompt. */
	const prompts: string[] = [];
	const mock = createMockModel({
		id: model.id,
		provider: model.provider,
		// A reported cache write keeps the prompt cache warm for the resume.
		handler: { content: ["Done."], usage: { input: 10, cacheWrite: 100 } },
	});
	const createStream = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		createStream(
			settings,
			(streamModel, context, options) => {
				prompts.push((context.systemPrompt ?? []).join("\n"));
				return mock.stream(streamModel, context, options);
			},
			slow,
		),
	);
	await using kit = new LeanSessionKit("pi-secrets-resume-", { keys: ["anthropic"] });
	const live = await kit.start({
		model,
		settings: Settings.isolated({ "compaction.enabled": false }),
		sessionManager: SessionManager.create(kit.dir.path(), kit.dir.join("sessions")),
	});
	await live.prompt("Start.");
	const file = live.sessionManager.getSessionFile();
	if (!file) throw new Error("The session has no file");
	await live.dispose();

	const resumed = await kit.start({
		model,
		settings: Settings.isolated({ "compaction.enabled": false, "secrets.enabled": "off" }),
		sessionManager: await SessionManager.open(file),
	});
	await resumed.prompt("Go on.");

	expect(prompts.map(prompt => prompt.includes(SECRETS_RULE))).toEqual([true, false]);
}, 30_000);

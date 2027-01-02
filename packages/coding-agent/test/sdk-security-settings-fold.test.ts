import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** The Hide Secrets rule the system prompt renders (`system-prompt.md`). */
const SECRETS_RULE = "Secrets: pass `$$SEC<N>$$`";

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

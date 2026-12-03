/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { configureCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { effect, register } from "../config/registry";

// ────────────────────────────────────────────────────────────────────────
// Providers
// ────────────────────────────────────────────────────────────────────────

export const SECRETS_MODES = ["auto", "on", "off"] as const;
export type SecretsMode = (typeof SECRETS_MODES)[number];

export function isSecretsScannerEnabled(mode: SecretsMode): boolean {
	return mode === "on";
}

export function isSecretsPasteEnabled(mode: SecretsMode): boolean {
	return mode !== "off";
}

export const cfgSecretsEnabled = register({
	id: "secrets.enabled",
	type: "enum",
	values: SECRETS_MODES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Hide Secrets",
		description:
			"auto: obfuscate pasted and @s: secrets; on: also scan env vars, secrets.yml, and built-in credential patterns; off: disabled",
	},
});
// Process-wide fallback for requests outside a session; a session's own requests redact per its
// settings (`withCredentialRedaction` in `sdk.ts`), whichever instance holds the effects.
effect(cfgSecretsEnabled, mode => configureCredentialRedaction(isSecretsScannerEnabled(mode)));

/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, effect, type ObjectSchema, operatorValue, type ScopeLike, type SettingValueOf } from "./registry";
import type { AuthAccountPolicies } from "@oh-my-pi/pi-ai/auth-storage";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { authProviders, providerDisabledReason } from "@oh-my-pi/pi-catalog/compat/auth";
import type { cfgDefaultThinkingLevel } from "../session/settings";

/** Display metadata for one model tag. */
export interface ModelTagDef {
	name: string;
	color?: string;
	/** If true, the role is functional but not shown in the model selector UI. */
	hidden?: boolean;
}

/** Model tags keyed by tag id (`modelTags`). */
export type ModelTagsSettings = Record<string, ModelTagDef>;

/**
 * One saved model preset (`modelPresets.<name>`): the role assignments and default thinking level
 * captured by `/modelpreset save` or the model hub. A session on it takes these over `modelRoles`;
 * a `null` role is unset even where config assigns it, and roles the preset leaves out come from config.
 */
export interface ModelPreset {
	modelRoles: Record<string, string | null>;
	/** `defaultThinkingLevel` at save time; absent in hand-written presets that leave it alone. */
	defaultThinkingLevel?: SettingValueOf<typeof cfgDefaultThinkingLevel>;
}

/**
 * The model preset a session is on, recorded in its session file: `modelPresets.<preset>` as it is
 * now, under the session's own edits not yet saved back with `/modelpreset save`: `roles` (`null`
 * unsets a role) and `defaultThinkingLevel`. Without `preset`, the edits apply over config
 * `modelRoles` alone (role edits made on no preset with `modelRoleStorage: session`).
 */
export interface SessionModelPreset {
	preset?: string;
	roles?: Record<string, string | null>;
	defaultThinkingLevel?: SettingValueOf<typeof cfgDefaultThinkingLevel>;
}

/** Whether the session holds edits of its own over its preset (see {@link SessionModelPreset}). */
export function hasSessionModelPresetEdits(preset: SessionModelPreset): boolean {
	return preset.roles !== undefined || preset.defaultThinkingLevel !== undefined;
}

const EMPTY_STRING_ARRAY: string[] = [];
const EMPTY_STRING_RECORD: Record<string, string> = {};
const DEFAULT_CYCLE_ORDER: string[] = ["smol", "default", "slow"];
const EMPTY_MODEL_TAGS_RECORD: ModelTagsSettings = {};
const EMPTY_MODEL_PRESETS_RECORD: Record<string, ModelPreset> = {};
const EMPTY_AUTH_ACCOUNT_POLICIES: AuthAccountPolicies = [];
/** Role → model selector or ordered selectors; `null` unsets the role. */
const MODEL_ROLES_SCHEMA = { "[string]": "string | string[] | null" };

// Auth broker — credentials proxied through a remote `omp auth-broker serve`
// host. Hidden from the UI; populate via env vars or hand-edited config.yml. Env takes
// precedence so per-machine overrides remain trivial. The connection itself is resolved by
// `@oh-my-pi/pi-ai/auth-broker/discover` from env + global config.yml only (project layers
// never redirect credentials); these definitions own validation, CLI, and `cfg://` display.
export const cfgAuthBrokerUrl = register({
	id: "auth.broker.url",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_URL",
});

export const cfgAuthBrokerToken = register({
	id: "auth.broker.token",
	type: "string",
	default: undefined,
	env: "OMP_AUTH_BROKER_TOKEN",
	credential: true,
});

/** Allow `omp auth-broker` (`serve`, `login`, `list`) to discover and execute installed extensions. */
export const cfgAuthBrokerExtensions = register({
	id: "auth.broker.extensions",
	type: "boolean",
	default: false,
});

/** Allow `omp auth-gateway serve` to discover and execute installed extensions. */
export const cfgAuthGatewayExtensions = register({
	id: "auth.gateway.extensions",
	type: "boolean",
	default: false,
});

/**
 * Force sealing new credentials in this machine's agent.db under a master key kept in the OS
 * credential vault on or off. Unset, a store keeps its mode: encrypted stays encrypted, plaintext
 * stays plaintext, and a fresh store encrypts when the vault answers without prompting (never on
 * headless hosts). Like the broker connection, read by `@oh-my-pi/pi-ai/auth-broker/discover` from
 * env + global config.yml only; this definition owns validation, CLI, and `cfg://` display.
 */
export const cfgAuthEncrypt = register({
	id: "auth.encrypt",
	type: "boolean",
	default: undefined,
	env: "OMP_AUTH_ENCRYPT",
});

export const cfgAuthAccountPolicies = register({
	id: "auth.accountPolicies",
	type: "array",
	default: EMPTY_AUTH_ACCOUNT_POLICIES,
	schema: [
		{
			"+": "reject",
			provider: "string >= 1",
			account: {
				"+": "reject",
				"email?": "string >= 1",
				"accountId?": "string >= 1",
				"projectId?": "string >= 1",
				"orgId?": [
					"string >= 1",
					"@",
					"Organization or workspace qualifier; needs another identity field beside it.",
				],
			},
			"priority?": ["number", "@", "Accounts with a higher value are used first."],
			"reservePct?": ["0 <= number <= 100", "@", "Remaining quota percentage to keep unused on this account."],
			"reclaimAbovePct?": [
				"0 < number <= 100",
				"@",
				"Remaining quota percentage, above the reserve, at which sessions return to this account.",
			],
		} satisfies ObjectSchema<AuthAccountPolicies[number]>,
		"[]",
	],
});

/** Providers the auth rules pause (`disabled "<reason>"`) as of startup, offered as opt-back-in choices. */
const PAUSED_PROVIDER_CHOICES = authProviders().flatMap(provider => {
	const reason = providerDisabledReason(provider.id);
	return reason === undefined ? [] : [{ value: provider.id, label: provider.name, description: reason }];
});

/**
 * Paused providers the user turns back on, accepting the risk their pause reason names. Read
 * through {@link cfgOperatorUnpausedProviders}: a project layer never turns a paused provider on.
 */
export const cfgAuthUnpausedProviders = register({
	id: "auth.unpausedProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Unpaused Providers",
		description:
			"Turn providers we paused back on: login, token refresh and stored credentials work again. Each pause names the account risk you accept. Project settings cannot set this",
		options: PAUSED_PROVIDER_CHOICES,
		// The editor writes the global layer; hide it while a project layer supplies a (disregarded) list.
		condition: "unpausedProvidersNotProject",
	},
});

/** `auth.unpausedProviders` from operator layers only; the value the process applies. */
export const cfgOperatorUnpausedProviders = operatorValue(cfgAuthUnpausedProviders);
effect(cfgOperatorUnpausedProviders, setUnpausedProviders);

export const cfgUsageRefreshInterval = register({
	id: "usage.refreshInterval",
	type: "enum",
	values: ["30s", "1m", "5m", "off"] as const,
	default: "5m",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Usage Refresh",
		description:
			"How often omp polls provider usage endpoints for the status-line quota and account ranking. Off: no background polls; usage comes from response headers, /usage and resets. An auth broker polls on its own schedule",
		options: [
			{ value: "30s", label: "30 seconds" },
			{ value: "1m", label: "1 minute" },
			{ value: "5m", label: "5 minutes" },
			{ value: "off", label: "Off", description: "Never poll usage endpoints in the background" },
		],
	},
});

const USAGE_REFRESH_INTERVAL_MS = { "30s": 30_000, "1m": 60_000, "5m": 300_000, off: null } as const;

/** `usage.refreshInterval` in milliseconds; `null` when polling is off. */
export function usageRefreshIntervalMs(settings: ScopeLike): number | null {
	return USAGE_REFRESH_INTERVAL_MS[cfgUsageRefreshInterval.get(settings)];
}

export const cfgEnabledModels = register({
	id: "enabledModels",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "models" },
});

export const cfgDisabledProviders = register({
	id: "disabledProviders",
	type: "array",
	default: EMPTY_STRING_ARRAY,
	pathScoped: { valuesKey: "providers" },
});

export const cfgModelRoleStorage = register({
	id: "modelRoleStorage",
	type: "enum",
	values: ["global", "project", "session"] as const,
	default: "global",
	ui: {
		tab: "model",
		group: "Prompt",
		label: "Model Role Storage",
		description: "Where model role edits apply and whether preset switches change the startup preset",
		options: [
			{
				value: "global",
				label: "Global",
				description: "Save role models and the startup preset in the active profile config",
			},
			{
				value: "project",
				label: "Per-project",
				description: "Choose project or global roles; save the startup preset globally",
			},
			{
				value: "session",
				label: "Session only",
				description: "Keep role edits and preset switches in this session without changing config",
			},
		],
	},
});

export const cfgModelRoles = register({
	id: "modelRoles",
	type: "record",
	default: EMPTY_STRING_RECORD,
	schema: MODEL_ROLES_SCHEMA,
});

/** Total provider budget for one native judge candidate, including setup and retries. */
export const cfgJudgmentAttemptTimeoutMs = register({
	id: "judgment.attemptTimeoutMs",
	type: "number",
	default: 3_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("judgment.attemptTimeoutMs must be a positive safe integer");
		}
	},
});

/** Named model presets; no settings-panel UI — managed by `/modelpreset` and the model hub. */
export const cfgModelPresets = register({
	id: "modelPresets",
	type: "record",
	default: EMPTY_MODEL_PRESETS_RECORD,
	schema: {
		"[string]": [
			{
				"+": "reject",
				modelRoles: MODEL_ROLES_SCHEMA,
				"defaultThinkingLevel?": [
					"string",
					"@",
					"Level such as `high` or `auto`; short forms like `med` work too.",
				],
			} satisfies ObjectSchema<ModelPreset>,
			"|",
			"null",
		],
	},
});

/** The configured preset new sessions start on. */
export const cfgModelPreset = register({ id: "modelPreset", type: "string", default: undefined });

export const cfgModelTags = register({
	id: "modelTags",
	type: "record",
	default: EMPTY_MODEL_TAGS_RECORD,
	schema: {
		"[string]": [
			{
				"+": "reject",
				"name?": ["string", "@", "Defaults to the role's built-in name, or its id."],
				"color?": "string",
				"hidden?": ["boolean", "@", "Keep the role working but leave it out of the model selector."],
			} satisfies ObjectSchema<Partial<ModelTagDef>>,
			"|",
			"null",
		],
	},
});

export const cfgModelProviderOrder = register({ id: "modelProviderOrder", type: "array", default: EMPTY_STRING_ARRAY });

export const cfgCycleOrder = register({ id: "cycleOrder", type: "array", default: DEFAULT_CYCLE_ORDER });

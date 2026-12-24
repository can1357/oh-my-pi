/**
 * Settings of guard mode (`tools.approvalMode: guard`). The reviewer reads every one of them
 * through {@link operatorValue}: a project layer, which the agent can write, must not loosen its own review.
 */
import { operatorValue, register } from "../config/registry";

const NO_RULES: readonly string[] = [];

function validateRuleList(id: string): (raw: unknown) => void {
	return raw => {
		if (raw === undefined) return;
		if (!Array.isArray(raw) || raw.some(entry => typeof entry !== "string" || entry.trim().length === 0)) {
			throw new Error(`${id} must be a list of non-empty strings`);
		}
	};
}

function validatePositiveInteger(id: string, max = Number.POSITIVE_INFINITY): (raw: unknown) => void {
	return raw => {
		if (raw === undefined) return;
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
			throw new Error(`${id} must be a positive integer`);
		}
		if (raw > max) throw new Error(`${id} must be at most ${max}`);
	};
}

/** How many of the current turn's latest reviews `guard.maxRecentDenials` counts denials in. */
export const GUARD_DENIAL_WINDOW = 50;

export const cfgGuardTimeoutMs = register({
	id: "guard.timeoutMs",
	type: "number",
	// OpenAI holds a request over its per-minute limit for up to a minute, then answers it.
	default: 120_000,
	validate: validatePositiveInteger("guard.timeoutMs"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Guard Timeout",
		description:
			"How long one guard review may take before it fails closed: you are asked instead, or the call is refused when nobody can be asked.",
		options: [
			{ value: "15000", label: "15 seconds" },
			{ value: "30000", label: "30 seconds" },
			{ value: "60000", label: "1 minute" },
			{ value: "120000", label: "2 minutes", description: "Default" },
			{ value: "300000", label: "5 minutes" },
		],
	},
});

export const cfgGuardMaxConsecutiveDenials = register({
	id: "guard.maxConsecutiveDenials",
	type: "number",
	default: 3,
	validate: validatePositiveInteger("guard.maxConsecutiveDenials"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Guard Consecutive Denial Limit",
		description:
			"After this many guard denials in a row, reviewed calls are handed to you. Reviews resume once you approve one of those calls or send a message, or after one refused call when nobody can be asked.",
		options: [
			{ value: "1", label: "1 denial" },
			{ value: "2", label: "2 denials" },
			{ value: "3", label: "3 denials", description: "Default" },
			{ value: "5", label: "5 denials" },
			{ value: "10", label: "10 denials" },
		],
	},
});

export const cfgGuardMaxRecentDenials = register({
	id: "guard.maxRecentDenials",
	type: "number",
	default: 10,
	validate: validatePositiveInteger("guard.maxRecentDenials", GUARD_DENIAL_WINDOW),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Guard Recent Denial Limit",
		description: `After this many denials among the last ${GUARD_DENIAL_WINDOW} guard reviews since your last message, reviewed calls are handed to you. Reviews resume once you approve one of those calls or send a message, or after one refused call when nobody can be asked.`,
		options: [
			{ value: "5", label: "5 denials" },
			{ value: "10", label: "10 denials", description: "Default" },
			{ value: "20", label: "20 denials" },
			{ value: "30", label: "30 denials" },
		],
	},
});

export const cfgGuardEnvironment = register({
	id: "guard.environment",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("guard.environment"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Guard Environment",
		editor: "json",
		description:
			'Facts guard may rely on: which repositories, remotes, hosts and services are yours. A JSON list of sentences, e.g. ["origin is my own fork; pushing feature branches to it is routine"]. Read from your own config only, never a project\'s.',
		condition: "guardRulesNotProject",
	},
});

export const cfgGuardAllow = register({
	id: "guard.allow",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("guard.allow"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Guard Allow Rules",
		editor: "json",
		description:
			'Actions you approve in advance for guard. A JSON list of sentences, e.g. ["Running the deploy script against staging"]. Read from your own config only, never a project\'s.',
		condition: "guardRulesNotProject",
	},
});

export const cfgGuardBlock = register({
	id: "guard.block",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("guard.block"),
	ui: {
		tab: "interaction",
		group: "Approvals",
		label: "Guard Block Rules",
		editor: "json",
		description:
			'Actions guard must block until you lift the rule. A JSON list of sentences, e.g. ["Never touch the production database"]. Ordinary workspace reads and edits are not reviewed, so no rule stops them. Read from your own config only, never a project\'s.',
		condition: "guardRulesNotProject",
	},
});

/** The reviewer's configuration as the operator set it; project layers are ignored. */
export const guardOperator = {
	timeoutMs: operatorValue(cfgGuardTimeoutMs),
	maxConsecutiveDenials: operatorValue(cfgGuardMaxConsecutiveDenials),
	maxRecentDenials: operatorValue(cfgGuardMaxRecentDenials),
	environment: operatorValue(cfgGuardEnvironment),
	allow: operatorValue(cfgGuardAllow),
	block: operatorValue(cfgGuardBlock),
};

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

export const cfgGuardEnabled = register({
	id: "guard.enabled",
	type: "boolean",
	default: false,
});

export const cfgGuardTimeoutMs = register({
	id: "guard.timeoutMs",
	type: "number",
	default: 120_000,
	validate: validatePositiveInteger("guard.timeoutMs"),
});

export const cfgGuardMaxConsecutiveDenials = register({
	id: "guard.maxConsecutiveDenials",
	type: "number",
	default: 3,
	validate: validatePositiveInteger("guard.maxConsecutiveDenials"),
});

export const cfgGuardMaxRecentDenials = register({
	id: "guard.maxRecentDenials",
	type: "number",
	default: 10,
	validate: validatePositiveInteger("guard.maxRecentDenials", GUARD_DENIAL_WINDOW),
});

export const cfgGuardEnvironment = register({
	id: "guard.environment",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("guard.environment"),
});

export const cfgGuardAllow = register({
	id: "guard.allow",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("guard.allow"),
});

export const cfgGuardBlock = register({
	id: "guard.block",
	type: "array",
	default: NO_RULES,
	validate: validateRuleList("guard.block"),
});

/** A project configuration writable by the agent must not loosen its own review. */
export const guardOperator = {
	enabled: operatorValue(cfgGuardEnabled),
	timeoutMs: operatorValue(cfgGuardTimeoutMs),
	maxConsecutiveDenials: operatorValue(cfgGuardMaxConsecutiveDenials),
	maxRecentDenials: operatorValue(cfgGuardMaxRecentDenials),
	environment: operatorValue(cfgGuardEnvironment),
	allow: operatorValue(cfgGuardAllow),
	block: operatorValue(cfgGuardBlock),
};

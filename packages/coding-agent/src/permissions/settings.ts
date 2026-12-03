import { isRecord } from "@oh-my-pi/pi-utils";
import { register } from "../config/registry";

export type CapabilityPolicyValue =
	| "approve"
	| "deny"
	| "prompt"
	| "nudge"
	| {
			action: "approve" | "deny" | "prompt" | "nudge";
			reason?: string;
			directions?: string;
			suggested_tool?: string;
			nudge_key?: string;
			prompt?: {
				cacheable?: boolean;
				timeout_ms?: number;
			};
	  };

function validatePoliciesArray(raw: unknown): void {
	if (raw === undefined || raw === null) return;
	if (!Array.isArray(raw)) {
		throw new Error(`Invalid permissions.policies: expected a list of string paths, got ${Bun.inspect(raw)}`);
	}
	for (const item of raw) {
		if (typeof item !== "string") {
			throw new Error(`Invalid permissions.policies entry: expected string path, got ${Bun.inspect(item)}`);
		}
	}
}

function parsePoliciesArray(value: unknown): string[] {
	validatePoliciesArray(value);
	if (!Array.isArray(value)) {
		throw new Error(`Invalid permissions.policies: expected a list of string paths, got ${Bun.inspect(value)}`);
	}
	const out: string[] = [];
	for (const item of value) {
		const trimmed = (item as string).trim();
		if (trimmed.length > 0) out.push(trimmed);
	}
	return out;
}

function isCapabilityValue(value: unknown): value is CapabilityPolicyValue {
	if (value === "approve" || value === "deny" || value === "prompt" || value === "nudge") return true;
	if (!isRecord(value)) return false;
	return (
		value.action === "approve" || value.action === "deny" || value.action === "prompt" || value.action === "nudge"
	);
}

export function normalizeCapabilitiesRecord(value: unknown): Record<string, CapabilityPolicyValue> | undefined {
	if (!isRecord(value)) return undefined;
	const out: Record<string, CapabilityPolicyValue> = {};
	for (const [k, v] of Object.entries(value)) {
		if (v === undefined || v === null) continue;
		if (isCapabilityValue(v)) {
			if (isRecord(v)) {
				const sanitized: Record<string, unknown> = { action: v.action };
				if (v.reason !== undefined) sanitized.reason = v.reason;
				if (v.directions !== undefined) sanitized.directions = v.directions;
				if (v.suggested_tool !== undefined) sanitized.suggested_tool = v.suggested_tool;
				if (v.nudge_key !== undefined) sanitized.nudge_key = v.nudge_key;
				if (v.prompt !== undefined) sanitized.prompt = v.prompt;
				out[k] = sanitized as CapabilityPolicyValue;
			} else {
				out[k] = v;
			}
		} else {
			// Preserve malformed/unknown capability values so Rego's Band 850 `builtin.policy_error`
			// fails closed instead of silently dropping the entry to default mode.
			out[k] = (typeof v === "string" ? v : { action: "__invalid__" }) as CapabilityPolicyValue;
		}
	}
	return out;
}

export const cfgPermissionsPolicies = register({
	id: "permissions.policies",
	default: [] as string[],
	type: "array",
	ui: {
		tab: "tools",
		group: "Permissions",
		label: "Permission Policies",
		description: "Additional Rego policy files or directories loaded by the operator layer",
	},
	validate: validatePoliciesArray,
	normalize(value: unknown) {
		return parsePoliciesArray(value);
	},
});

export const cfgPermissionsCapabilities = register({
	id: "permissions.capabilities",
	default: {} as Record<string, CapabilityPolicyValue>,
	type: "record",
	ui: {
		tab: "tools",
		group: "Permissions",
		label: "Permission Capabilities",
		description: "Map capability IDs (e.g. gitlab.read) to approve, prompt, deny, or nudge",
	},
	normalize(value: unknown) {
		return normalizeCapabilitiesRecord(value) ?? {};
	},
});

export const cfgPermissionsExecutionTimeoutMs = register({
	id: "permissions.executionTimeoutMs",
	default: 50,
	type: "number",
	ui: {
		tab: "tools",
		group: "Permissions",
		label: "Permission Evaluation Timeout (ms)",
		description: "Maximum execution time in milliseconds for a single Rego policy evaluation (5–5000)",
	},
	validate(raw: unknown) {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 5 || raw > 5000) {
			throw new Error(
				`Invalid permissions.executionTimeoutMs: expected an integer from 5 to 5000 milliseconds, got ${Bun.inspect(raw)}.`,
			);
		}
	},
	normalize(value: unknown) {
		if (typeof value !== "number" || !Number.isFinite(value)) return value;
		return Math.min(5000, Math.max(5, Math.round(value)));
	},
});

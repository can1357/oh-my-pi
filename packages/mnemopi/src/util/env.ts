export type Env = Record<string, string | undefined>;

const TRUE_VALUES: Record<string, true> = { "1": true, true: true, yes: true, on: true };

export function envString(name: string, defaultValue = "", env: Env = process.env): string {
	const value = env[name];
	return value === undefined ? defaultValue : value;
}

export function envOptionalString(name: string, env: Env = process.env): string | undefined {
	const value = env[name]?.trim();
	return value ? value : undefined;
}

/** Unset or blank → `defaultValue`; otherwise true only for `1`/`true`/`yes`/`on`, so a malformed value disables. */
export function envFlag(name: string, defaultValue: boolean, env: Env = process.env): boolean {
	const value = env[name]?.trim().toLowerCase();
	if (!value) return defaultValue;
	return TRUE_VALUES[value] === true;
}

export function envInt(name: string, defaultValue: number, env: Env = process.env): number {
	const raw = env[name]?.trim();
	if (!raw) return defaultValue;
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) ? value : defaultValue;
}

export function envFloat(name: string, defaultValue: number, env: Env = process.env): number {
	const raw = env[name]?.trim();
	if (!raw) return defaultValue;
	const value = Number.parseFloat(raw);
	return Number.isFinite(value) ? value : defaultValue;
}

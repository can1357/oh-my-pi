export function numberField(value: unknown) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function stringField(value: unknown) {
	return typeof value === "string" ? value : "";
}

export function pick(params: Record<string, unknown>, ...keys: string[]) {
	for (const key of keys) {
		if (params[key] !== undefined) return params[key];
	}
	const lower = new Map(Object.keys(params).map(key => [key.toLowerCase(), key]));
	for (const key of keys) {
		const actual = lower.get(key.toLowerCase());
		if (actual !== undefined) return params[actual];
	}
	return undefined;
}

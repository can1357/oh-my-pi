/** The fields that say which id a row is sent under. */
interface WireIdentity {
	provider: string;
	id: string;
	requestModelId?: string;
}

/**
 * Whether discovery sends `spec` under the id its endpoint listed it by, under its
 * provider's own prefix (`<provider>/<id>`): that wire id is the listing's, not one a
 * catalog collapse or an alias chose.
 */
export function isListedUnderOwnPrefix(spec: WireIdentity): boolean {
	return spec.requestModelId === `${spec.provider}/${spec.id}`;
}

/** `wireId` under `prefix`, once: a wire id already sent under it stays as it is. */
export function underPrefix(wireId: string, prefix: string): string {
	return wireId.startsWith(prefix) ? wireId : `${prefix}${wireId}`;
}

/** `routing` with each wire id under `prefix`: a model's routed effort variants are listed as it is. */
export function prefixedEffortRouting(
	routing: Readonly<Record<string, string>>,
	prefix: string,
): Record<string, string> {
	const prefixed = Object.entries(routing).map(([effort, wireId]) => [effort, underPrefix(wireId, prefix)] as const);
	return Object.fromEntries(prefixed);
}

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

/**
 * Whether `spec` is sent under its provider's own prefix while its public id carries
 * none: its listing's id, or the target of an authored alias listed under that prefix
 * (`openai/gpt-5.6-sol-pro` sends `openai/gpt-5.6-sol`). No catalog row is sent that way.
 */
export function isSentUnderOwnPrefix(spec: WireIdentity): boolean {
	const prefix = `${spec.provider}/`;
	return spec.requestModelId?.startsWith(prefix) === true && !spec.id.startsWith(prefix);
}

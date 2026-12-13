/** Build an unsigned base64url JWT fixture carrying the given claims and optional header. */
export function encodeTestJwt(
	claims: Record<string, unknown> = {},
	header: Record<string, unknown> = { alg: "none", typ: "JWT" },
): string {
	const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${b64(header)}.${b64(claims)}.sig`;
}

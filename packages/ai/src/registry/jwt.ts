const BASE64URL = /^[A-Za-z0-9_-]+$/;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true });

/** Decodes JWT claims without verifying the signature. */
export function decodeJwtPayload(token: string, strict = false): Record<string, unknown> | null {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return null;
	if (strict && !parts.every(part => BASE64URL.test(part))) return null;
	return decodeJwtJsonSegment(parts[1], strict);
}

/** Decode a compact JWT header or payload segment, without verifying it. */
export function decodeJwtJsonSegment(segment: string, strict = false): Record<string, unknown> | null {
	if (strict && !BASE64URL.test(segment)) return null;
	try {
		const bytes = Buffer.from(segment, "base64url");
		if (strict && bytes.toString("base64url") !== segment) return null;
		const text = strict ? STRICT_UTF8.decode(bytes) : bytes.toString("utf8");
		const decoded: unknown = JSON.parse(text);
		return decoded !== null && typeof decoded === "object" && (!strict || !Array.isArray(decoded))
			? (decoded as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Epoch ms of a JWT `exp` claim minus `skewMs`, or undefined when absent. */
export function jwtExpiryMs(token: string, skewMs: number): number | undefined {
	const exp = decodeJwtPayload(token)?.exp;
	return typeof exp === "number" && Number.isFinite(exp) ? exp * 1000 - skewMs : undefined;
}

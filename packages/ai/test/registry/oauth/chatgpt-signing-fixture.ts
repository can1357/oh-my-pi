import { generateKeyPairSync, sign } from "node:crypto";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const fixtureJwk = {
	...publicKey.export({ format: "jwk" }),
	kid: "fixture-key",
	alg: "RS256",
	use: "sig",
};

export function signedToken(claims: Record<string, unknown>, header: Record<string, unknown> = {}): string {
	const encodedHeader = Buffer.from(JSON.stringify({ alg: "RS256", kid: fixtureJwk.kid, ...header })).toString(
		"base64url",
	);
	const encodedClaims = Buffer.from(JSON.stringify(claims)).toString("base64url");
	const content = `${encodedHeader}.${encodedClaims}`;
	return `${content}.${sign("RSA-SHA256", Buffer.from(content), privateKey).toString("base64url")}`;
}

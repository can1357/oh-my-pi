import { describe, expect, test } from "bun:test";
import { canonicalQuery, formatAmzDate, getSigningKey, signRequest, toHex } from "@oh-my-pi/pi-ai/providers/aws-sigv4";

const CREDS = {
	accessKeyId: "AKIDEXAMPLE",
	secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const REGION = "us-east-1";
const SERVICE = "service";
// 2015-08-30T12:36:00Z -> longDate 20150830T123600Z, shortDate 20150830.
const DATE = new Date("2015-08-30T12:36:00Z");

describe("aws-sigv4 helpers", () => {
	test("formatAmzDate", () => {
		expect(formatAmzDate(DATE)).toEqual({ longDate: "20150830T123600Z", shortDate: "20150830" });
	});

	test("derived signing key matches spec sample", async () => {
		// Reference value from AWS docs:
		//   https://docs.aws.amazon.com/IAM/latest/UserGuide/signature-v4-examples.html
		const key = await getSigningKey(CREDS.secretAccessKey, "20150830", REGION, "iam");
		expect(toHex(key)).toBe("c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");
	});
});

// AWS orders encoded parameter names by character code, then duplicate values.
test.each([
	["x=1&%7B=2", "%7B=2&x=1"],
	["bar=2&Foo=1", "Foo=1&bar=2"],
	["a=2&a=1", "a=1&a=2"],
	[undefined, ""],
])("canonicalizes the query %s", (query, expected) => {
	expect(canonicalQuery(query)).toBe(expected);
});

const request = {
	host: "example.amazonaws.com",
	path: "/",
	region: REGION,
	service: SERVICE,
	credentials: CREDS,
	date: DATE,
};
const authPrefix = "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ";

// Hashes and signatures cross-verified against @smithy/signature-v4.
test.each([
	[
		"GET",
		"",
		{},
		"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		"726c5c4879a6b4ccbbd3b24edbd6b8826d34f87450fbbf4e85546fc7ba9c1642",
		"",
	],
	[
		"POST",
		'{"hello":"world"}',
		{ "content-type": "application/json" },
		"93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588",
		"e9744044f72be2a6e5082cdcebb673e0a1daf890c82cc130d46abd3769ca15e0",
		"content-type;",
	],
] as const)("signs %s like the reference SDK", async (method, body, headers, hash, signature, extra) => {
	const signed = await signRequest({ ...request, method, body: new TextEncoder().encode(body), headers });
	expect(signed["x-amz-date"]).toBe("20150830T123600Z");
	expect(signed["x-amz-content-sha256"]).toBe(hash);
	expect(signed.authorization).toBe(
		`${authPrefix}SignedHeaders=${extra}host;x-amz-content-sha256;x-amz-date, Signature=${signature}`,
	);
});

test("includes the session token in both headers and signature scope", async () => {
	const signed = await signRequest({
		...request,
		method: "GET",
		body: new Uint8Array(0),
		credentials: { ...CREDS, sessionToken: "AQoDYXdzEJr..." },
	});
	expect(signed["x-amz-security-token"]).toBe("AQoDYXdzEJr...");
	expect(signed.authorization).toContain("x-amz-security-token");
});

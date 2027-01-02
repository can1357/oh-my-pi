import { expect, test } from "bun:test";
import { detectPastedSecrets, isUnsafeSecretName } from "../src/secrets/detect";

const stripeKey = ["sk", "test", "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"].join("_");
const highEntropy = "aB9$kL2mN8pQ4rT7vW1xZ3";

test("finds exact value spans in paste order, without consuming Unicode, quotes, or URL delimiters", () => {
	const text = `🔒 postgres://u:supersecretpw@db\nexport API_TOKEN="${stripeKey}"`;
	const expected = [
		{ value: "supersecretpw", kind: "url-password" },
		{ value: stripeKey, kind: "pattern" },
	];
	expect(detectPastedSecrets(text)).toEqual(
		expected.map(span => {
			const start = text.indexOf(span.value);
			return expect.objectContaining({ ...span, start, end: start + span.value.length });
		}),
	);
});

test("prefers credential shapes over overlapping URL passwords", () => {
	const text = [
		`API_TOKEN='${stripeKey}'`,
		`postgres://u:${stripeKey}@db`,
		'DATABASE_PASSWORD="postgres://u:supersecretpw@db"',
		`Bearer ${stripeKey}`,
	].join("\n");
	expect(detectPastedSecrets(text).map(({ kind, value }) => [kind, value])).toEqual([
		["pattern", stripeKey],
		["pattern", stripeKey],
		["url-password", "supersecretpw"],
		["pattern", stripeKey],
	]);
});

test("keeps PEM armor and body together", () => {
	const pem = [
		["-----BEGIN ", "PRIVATE KEY", "-----"].join(""),
		"synthetic-pem-body",
		["-----END ", "PRIVATE KEY", "-----"].join(""),
	].join("\n");
	expect(detectPastedSecrets(pem).map(({ value, kind }) => [value, kind])).toEqual([[pem, "pattern"]]);
});

test("ignores arbitrary assignments that do not contain a credential pattern or URL password", () => {
	const text = [
		'API_KEY = os.environ.get("OPENAI_API_KEY", "local")',
		"const API_KEY = process.env.API_KEY;",
		'export API_TOKEN="my_real_secret_val"',
		"AUTH_TOKEN=bare-secret-value",
	].join("\n");
	expect(detectPastedSecrets(text)).toEqual([]);
});

test("accepts high entropy only for a standalone token and preserves its trimmed offset", () => {
	expect(detectPastedSecrets(`  ${highEntropy}\r\n`)).toEqual([
		{ value: highEntropy, kind: "high-entropy", label: "High-entropy token", start: 2, end: 2 + highEntropy.length },
	]);
	expect(detectPastedSecrets(`unstructured text ${highEntropy}`)).toEqual([]);
	for (const token of [
		"Xk3pQ9aZ_m2Rt7Lw-8vNc4Hy",
		"Xk3-pQ9-aZ2-mRt-7Lw-vNc-4Hy",
		"mRt-vNc-kLw-pQz-aZb-xYc-qWe",
		"ABCD-1234-EFGH-5678-IJKL",
		"Xk3(pQ9<aZ2>mRt[7Lw]vNc",
		`@${highEntropy}`,
	]) {
		expect(detectPastedSecrets(token).map(({ kind, value }) => [kind, value])).toEqual([["high-entropy", token]]);
	}
});

test.each([`${highEntropy}.com`, "Xk3.pQ9.aZ2.mRt.7Lw.vNc.key"])(
	"protects the entire credential with a filename-like suffix: %s",
	value => {
		expect(detectPastedSecrets(value)).toEqual([
			{ value, kind: "high-entropy", label: "High-entropy token", start: 0, end: value.length },
		]);
	},
);

test.each([
	"b171dfad5291605864ea5ab6d0fd85e226b0bc3b",
	"de305d54-75b4-431b-adb2-eb6b9e546014",
	"/usr/local/bin/file.ts",
	"relative8/path3/to/lib17/File33.ts",
	"C:\\Users\\a1B2c3D4e5F6g7H8\\file.txt",
	'"C:\\Users\\me\\Downloads\\Report_2026Q4.pdf"',
	"notes\\mem\\feedback\\Check2.md",
	"@C:\\Users\\me\\AppData\\Local\\Temp\\orca-paste-1796548749317-f3e10884-f161-4a8d-a4c7-c0581db5c487.jpg",
	"@Screenshot_2026-12-03_11-49-51.png",
	"https://example.com/foo/bar",
	"RandomA5b6C7d8E9f0@example.com",
	"camelCaseLongIdentifierName",
	"a-long-but-readable-kebab-identifier",
	"a_long_but_readable_snake_identifier",
	"PrayStation_POEM_6_DOME_v2.mp4",
	"PrayStation_POEM_6_DOME_v2",
	"getUserId_fromSessionToken",
	"XMLHttpRequest_polyfill_test",
	"fooBar_bazQux_isOkToRun",
	"__builtin_ia32_pmovmskb128",
	"EVP_sha256_digest_init",
	"XMLHttpRequest2_onload",
	"std::collections::HashMap",
	"Perspective(Option<Length>)",
	"HashMap<String,Option<usize>>",
	"HashMap<String,Vec<u8>>",
	"Screenshot_2026-12-03_11-49-51.png",
	"report-Q4_FINAL_v3.docx",
	"PrayStation_POEM_6_DOME_1080p.mp4",
	"nvidia-580xx-dkms-580.196.07-2",
	"d41d8cd98f00b204e9800998ecf8427e.JPG",
	"@s:random-a1B2c3D4e5F6g7h8",
	"$$CREDENTIAL_UCJ4FX2TWKQ6490:AA$$",
	`API_KEY=${highEntropy}`,
	"0123456789abcdef0123456789abcdef",
	"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
	"sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
	"blob:sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
	"db-prod-01.internal.example.com.:5432",
	"1.2.3-rc.1+build.202312061430",
	"15.4.0-canary.119+sha.5114f85",
	"7.0.0-nightly.20261201.g1a2b3c4d",
	"sha512-Tf9Oo0DwqCPxXT9PAati6uDl2lecy4Ufjbnf6ExYsrN7iZA6dA4e4XLaeTpuedVg5ff5vQWKEqKAQz7W+kZRCg==",
	"Ab1Ab1Ab1Ab1Ab1Ab1Ab1Ab1",
	"为什么我的Docker容器启动之后马上就退出了",
])("ignores non-secret input %s", text => {
	expect(detectPastedSecrets(text)).toEqual([]);
});

test.each([
	"token:9f86d081884c7d659a2feaa0c55ad015",
	"sha256:9f86d081884c7d659a2feaa0c55ad015",
	"blob:token:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
	"sha512-Tf9Oo0DwqCPxXT9PAati6uDl2lecy4Ufjbnf6ExYsrN7iZA6dA4e4XLaeTpuedVg5ff5vQWKEqKAQz7W+kZRCg=",
	"sha512-Tf9Oo0DwqCPxXT9PAati6uDl2lecy4Ufjbnf6ExYs",
	"aB9kL2mN8pQ4rT7vW1xZ3.com:5432",
	"1.2.3-aB9kL2mN8pQ4rT7vW1xZ3",
	"1.2.3-rc.1+aB9kL2mN8pQ4rT7vW1xZ3",
	"1.2.3-key.9f86d081.884c7d65.9a2feaa0",
])("protects a credential shaped like a digest, address, or version: %s", value => {
	expect(detectPastedSecrets(value).map(span => [span.kind, span.value])).toEqual([["high-entropy", value]]);
});

test("rejects values repasted as names, even after normalization", () => {
	expect(isUnsafeSecretName(stripeKey, "different value")).toBe(true);
	expect(isUnsafeSecretName("my secret token!", "prefix_MY_SECRETTOKEN_suffix")).toBe(true);
	expect(isUnsafeSecretName("service-SUPER_SECRET_PW-2026", "supersecretpw")).toBe(true);
	expect(isUnsafeSecretName("database-password", "supersecretpw")).toBe(false);
});

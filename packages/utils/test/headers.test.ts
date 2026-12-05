import { expect, it } from "bun:test";
import { HeaderGenerator, type BrowserName, type OperatingSystem } from "@oh-my-pi/pi-utils/headers";

// Captured from header-generator 2.1.82 for desktop navigation requests. Client hints
// are the three additional fields emitted for Chromium profiles.
const GOLDEN_NAVIGATION_FIELDS = [
	"accept",
	"accept-encoding",
	"accept-language",
	"sec-fetch-dest",
	"sec-fetch-mode",
	"sec-fetch-site",
	"sec-fetch-user",
	"upgrade-insecure-requests",
	"user-agent",
];
const GOLDEN_CHROMIUM_FIELDS = [
	...GOLDEN_NAVIGATION_FIELDS,
	"sec-ch-ua",
	"sec-ch-ua-mobile",
	"sec-ch-ua-platform",
].sort();

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

const cases: Array<[BrowserName, OperatingSystem, RegExp, string?]> = [
	["chrome", "windows", /Windows NT/, '"Windows"'],
	["chrome", "macos", /Macintosh/, '"macOS"'],
	["chrome", "linux", /Linux/, '"Linux"'],
	["firefox", "linux", /Linux/, undefined],
	["safari", "macos", /Macintosh/, undefined],
];

it.each(cases)("generates coherent %s headers for %s", (browser, os, osToken, platform) => {
	const headers = new HeaderGenerator({ browsers: [browser], operatingSystems: [os], rng: seeded(1) }).getHeaders();
	const ua = headers["user-agent"];
	expect(ua).toMatch(osToken);
	expect(Object.keys(headers).sort()).toEqual(platform ? GOLDEN_CHROMIUM_FIELDS : GOLDEN_NAVIGATION_FIELDS);
	if (platform !== undefined) {
		const version = ua.match(/Chrome\/(\d+)/)?.[1];
		expect(version).toBeDefined();
		for (const brand of ["Google Chrome", "Chromium"])
			expect(headers["sec-ch-ua"]).toContain(`"${brand}";v="${version}"`);
		expect(headers["sec-ch-ua-mobile"]).toBe("?0");
		expect(headers["sec-ch-ua-platform"]).toBe(platform);
	} else if (browser === "firefox") {
		const version = ua.match(/Firefox\/(\d+)\.0/)?.[1];
		expect(version).toBeDefined();
		expect(ua).toContain(`rv:${version}.0`);
	} else expect(ua).toContain("Version/26.");
});

it("honors locale preferences and explicit header overrides", () => {
	const headers = new HeaderGenerator({ browsers: ["firefox"], locales: ["fr-CA", "fr", "en"] }).getHeaders(
		undefined,
		{ accept: "application/json", cookie: "session=abc" },
	);
	expect(headers).toMatchObject({
		"accept-language": "fr-CA,fr;q=0.9,en;q=0.8",
		accept: "application/json",
		cookie: "session=abc",
	});
});

it("replaces generated fields case-insensitively when passed to Fetch", () => {
	const generator = new HeaderGenerator({ rng: () => 0 });
	const overrides = { Accept: "application/json", "X-Foo": "first", "x-foo": "last" };
	const generated = generator.getHeaders({}, overrides);
	expect(generated["X-Foo"]).toBe("last");
	const headers = new Headers(generated);
	expect(headers.get("accept")).toBe("application/json");
	expect(headers.get("x-foo")).toBe("last");
});

it("draws a reproducible sequence spanning all configured browsers", () => {
	const options = { browserListQuery: "last 3 versions" };
	const first = new HeaderGenerator({ ...options, rng: seeded(0xc0ffee) });
	const second = new HeaderGenerator({ ...options, rng: seeded(0xc0ffee) });
	const seen = new Set<string>();
	for (let index = 0; index < 25; index++) {
		const headers = first.getHeaders();
		expect(headers).toEqual(second.getHeaders());
		const family = headers["user-agent"].match(/(Chrome|Firefox|Version)\//)?.[1];
		if (family) seen.add(family);
	}
	expect(seen).toEqual(new Set(["Chrome", "Firefox", "Version"]));
});

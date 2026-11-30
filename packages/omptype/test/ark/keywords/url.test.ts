import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it("string.url and string.url.parse", () => {
	expect(type("string.url")("https://arktype.io")).toBe("https://arktype.io");
	expect(type("string.url.parse")("https://arktype.io")).toBeInstanceOf(URL);
	for (const def of ["string.url", "string.url.parse"] as const)
		expect(String(type(def)("arktype"))).toBe('must be a URL string (was "arktype")');
});

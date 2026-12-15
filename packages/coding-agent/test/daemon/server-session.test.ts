import { describe, expect, it } from "bun:test";
import { darwinPasswdEntryExists, macLoginSessionStale } from "../../src/daemon/server";

describe("macLoginSessionStale", () => {
	it("is false off darwin even when the lookup throws", () => {
		expect(
			macLoginSessionStale("linux", () => {
				throw new Error("No user exists for uid 501");
			}),
		).toBe(false);
	});

	it("is true on darwin when the lookup throws, false when it succeeds", () => {
		expect(
			macLoginSessionStale("darwin", () => {
				throw new Error("No user exists for uid 501");
			}),
		).toBe(true);
		expect(macLoginSessionStale("darwin", () => ({ username: "jamie" }))).toBe(false);
	});

	it("leaves the environment untouched (no USER/HOME/SHELL clearing is needed or done)", () => {
		const before = { HOME: process.env.HOME, USER: process.env.USER, SHELL: process.env.SHELL };
		let seen: Record<string, string | undefined> = {};
		expect(
			macLoginSessionStale("darwin", () => {
				seen = { HOME: process.env.HOME, USER: process.env.USER, SHELL: process.env.SHELL };
			}),
		).toBe(false);
		expect(seen).toEqual(before);
		expect({ HOME: process.env.HOME, USER: process.env.USER, SHELL: process.env.SHELL }).toEqual(before);
	});
});

describe("darwinPasswdEntryExists", () => {
	it("finds the current uid and misses a uid with no passwd entry", () => {
		if (process.platform !== "darwin" || typeof process.getuid !== "function") return;
		expect(darwinPasswdEntryExists(process.getuid())).toBe(true);
		expect(darwinPasswdEntryExists(999_999)).toBe(false);
	});
});

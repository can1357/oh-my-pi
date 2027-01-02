import { describe, expect, it } from "bun:test";
import { darwinPasswdEntryExists, macLoginSessionStale, passwdEntryExistsFromGetpwuidR } from "../../src/daemon/server";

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

describe("passwdEntryExistsFromGetpwuidR", () => {
	const ERANGE = 34;

	it("fails open on a non-ERANGE error rc, even with a null result", () => {
		// e.g. a transient Directory Services error: rc != 0 and *result is NULL, as for "no entry".
		// Must not count as missing, or a live daemon would shut down as stale.
		let calls = 0;
		expect(
			passwdEntryExistsFromGetpwuidR(() => {
				calls++;
				return { rc: 5, resultNonNull: false };
			}),
		).toBe(true);
		expect(calls).toBe(1);
	});

	it("counts rc 0 with a null result as missing", () => {
		expect(passwdEntryExistsFromGetpwuidR(() => ({ rc: 0, resultNonNull: false }))).toBe(false);
	});

	it("counts rc 0 with a non-null result as present", () => {
		expect(passwdEntryExistsFromGetpwuidR(() => ({ rc: 0, resultNonNull: true }))).toBe(true);
	});

	it("retries after ERANGE and then counts rc 0 with a null result as missing", () => {
		const attempts: number[] = [];
		const exists = passwdEntryExistsFromGetpwuidR(bufSize => {
			attempts.push(bufSize);
			return bufSize === 1024 ? { rc: ERANGE, resultNonNull: false } : { rc: 0, resultNonNull: false };
		});
		expect(exists).toBe(false);
		expect(attempts).toEqual([1024, 4096]);
	});

	it("fails open when ERANGE exhausts every buffer size", () => {
		const attempts: number[] = [];
		expect(
			passwdEntryExistsFromGetpwuidR(bufSize => {
				attempts.push(bufSize);
				return { rc: ERANGE, resultNonNull: false };
			}),
		).toBe(true);
		expect(attempts).toEqual([1024, 4096]);
	});
});

describe("darwinPasswdEntryExists", () => {
	it("finds the current uid and misses a uid with no passwd entry", () => {
		if (process.platform !== "darwin" || typeof process.getuid !== "function") return;
		expect(darwinPasswdEntryExists(process.getuid())).toBe(true);
		expect(darwinPasswdEntryExists(999_999)).toBe(false);
	});
});

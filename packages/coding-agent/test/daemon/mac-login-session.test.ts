import { describe, expect, it } from "bun:test";
import { macLoginSessionStale } from "../../src/daemon/server";

function throwing(error: unknown): () => never {
	return () => {
		throw error;
	};
}

function errorWith(code: string, message: string): Error & { code: string } {
	return Object.assign(new Error(message), { code });
}

describe("macLoginSessionStale", () => {
	it("is stale on darwin when the lookup fails with ENOENT", () => {
		const userInfo = throwing(errorWith("ENOENT", "ENOENT: no such file or directory, uv_os_get_passwd"));
		expect(macLoginSessionStale("darwin", userInfo)).toBe(true);
	});

	it("is stale on darwin when a codeless lookup fails as a missing user", () => {
		const userInfo = throwing(new Error("No user exists for uid 501"));
		expect(macLoginSessionStale("darwin", userInfo)).toBe(true);
	});

	it("is not stale on darwin when the lookup fails for another reason", () => {
		const userInfo = throwing(errorWith("EACCES", "EACCES: permission denied"));
		expect(macLoginSessionStale("darwin", userInfo)).toBe(false);
	});

	it("is not stale on darwin when the lookup succeeds", () => {
		expect(macLoginSessionStale("darwin", () => ({ username: "jamie" }))).toBe(false);
	});

	it("is not stale off darwin even when the lookup throws ENOENT", () => {
		const userInfo = throwing(errorWith("ENOENT", "ENOENT: no such file or directory"));
		expect(macLoginSessionStale("linux", userInfo)).toBe(false);
		expect(macLoginSessionStale("win32", userInfo)).toBe(false);
	});
});

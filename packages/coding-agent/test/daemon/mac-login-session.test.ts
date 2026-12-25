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

function systemError(fields: { errno: number; infoCode: string; message: string }): Error & {
	code: string;
	errno: number;
	syscall: string;
	info: { code: string };
} {
	return Object.assign(new Error(fields.message), {
		code: "ERR_SYSTEM_ERROR",
		errno: fields.errno,
		syscall: "uv_os_get_passwd",
		info: { code: fields.infoCode },
	});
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

	it("is stale on darwin when the lookup fails with ERR_SYSTEM_ERROR ENOENT", () => {
		const userInfo = throwing(
			systemError({
				errno: -2,
				infoCode: "ENOENT",
				message: "A system error occurred: uv_os_get_passwd returned ENOENT (no such file or directory)",
			}),
		);
		expect(macLoginSessionStale("darwin", userInfo)).toBe(true);
	});

	it("is not stale on darwin when ERR_SYSTEM_ERROR wraps EACCES", () => {
		const userInfo = throwing(
			systemError({
				errno: -13,
				infoCode: "EACCES",
				message: "A system error occurred: uv_os_get_passwd returned EACCES (permission denied)",
			}),
		);
		expect(macLoginSessionStale("darwin", userInfo)).toBe(false);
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

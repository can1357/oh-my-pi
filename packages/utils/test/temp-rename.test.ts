import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { renameWithRetries } from "@oh-my-pi/pi-utils/temp";

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
}

function lockError(code: string): NodeJS.ErrnoException {
	const err = new Error(`${code}: operation not permitted, rename`) as NodeJS.ErrnoException;
	err.code = code;
	return err;
}

/** Fail the first `failures` renames with `code`, then succeed. Sleeps resolve at once. */
function mockLockedRename(code: string, failures: number) {
	let attempts = 0;
	const rename = spyOn(fsPromises, "rename").mockImplementation(async () => {
		attempts++;
		if (attempts <= failures) throw lockError(code);
	});
	const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {});
	return { rename, sleep, attempts: () => attempts };
}

describe("renameWithRetries", () => {
	afterEach(() => {
		Object.defineProperty(process, "platform", platformDescriptor);
	});

	it("retries a transient Windows lock until the rename succeeds", async () => {
		setPlatform("win32");
		const { rename, sleep, attempts } = mockLockedRename("EPERM", 3);
		try {
			await renameWithRetries("from", "to");
			expect(attempts()).toBe(4);
		} finally {
			rename.mockRestore();
			sleep.mockRestore();
		}
	});

	it("throws the lock error after the bounded retry window", async () => {
		setPlatform("win32");
		const { rename, sleep, attempts } = mockLockedRename("EPERM", Number.POSITIVE_INFINITY);
		try {
			await expect(renameWithRetries("from", "to")).rejects.toMatchObject({ code: "EPERM" });
			expect(attempts()).toBeGreaterThan(1);
		} finally {
			rename.mockRestore();
			sleep.mockRestore();
		}
	});

	it("does not retry a permission error outside Windows", async () => {
		setPlatform("linux");
		const { rename, sleep, attempts } = mockLockedRename("EPERM", 1);
		try {
			await expect(renameWithRetries("from", "to")).rejects.toMatchObject({ code: "EPERM" });
			expect(attempts()).toBe(1);
			expect(sleep).not.toHaveBeenCalled();
		} finally {
			rename.mockRestore();
			sleep.mockRestore();
		}
	});

	it("does not retry a missing source on Windows", async () => {
		setPlatform("win32");
		const { rename, sleep, attempts } = mockLockedRename("ENOENT", 1);
		try {
			await expect(renameWithRetries("from", "to")).rejects.toMatchObject({ code: "ENOENT" });
			expect(attempts()).toBe(1);
		} finally {
			rename.mockRestore();
			sleep.mockRestore();
		}
	});
});

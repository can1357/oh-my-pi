import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { BoundedFileReadStatus, readBoundedFileChecked, writeLocalFileNoFollow } from "../native/index.js";
import { failureOf, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();
const encode = (text: string) => new TextEncoder().encode(text);

describe("bounded no-follow file I/O", () => {
	test("round-trips a write, enforces the byte limit, and truncates on overwrite", async () => {
		const file = path.join(tempDir("pi-bounded-fs-"), "nested", "data.txt");
		await writeLocalFileNoFollow(file, encode("hello world"));

		const exact = await readBoundedFileChecked(file, 11);
		expect(exact.status).toBe(BoundedFileReadStatus.Ok);
		expect(Buffer.from(exact.data!).toString()).toBe("hello world");

		const over = await readBoundedFileChecked(file, 10);
		expect(over.status).toBe(BoundedFileReadStatus.TooLarge);
		expect(over.data).toBeUndefined();

		await writeLocalFileNoFollow(file, encode("hi"));
		expect(fs.readFileSync(file, "utf8")).toBe("hi");
	});

	test("classifies a directory", async () => {
		const outcome = await readBoundedFileChecked(tempDir("pi-bounded-fs-"), 1024);
		expect(outcome.status).toBe(BoundedFileReadStatus.Directory);
		expect(outcome.data).toBeUndefined();
	});

	test.skipIf(process.platform === "win32")(
		"rejects a symlink on read and write without modifying the target",
		async () => {
			const dir = tempDir("pi-bounded-fs-");
			const target = path.join(dir, "target.txt");
			const link = path.join(dir, "link.txt");
			fs.writeFileSync(target, "original");
			fs.symlinkSync(target, link);

			const outcome = await readBoundedFileChecked(link, 1024);
			expect(outcome.status).toBe(BoundedFileReadStatus.Symlink);
			expect(outcome.data).toBeUndefined();

			expect(await failureOf(writeLocalFileNoFollow(link, encode("clobbered")))).toBeInstanceOf(Error);
			expect(fs.readFileSync(target, "utf8")).toBe("original");
		},
	);

	test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 32, 1.5])(
		"rejects invalid maxBytes %p instead of reading",
		async maxBytes => {
			const file = path.join(tempDir("pi-bounded-fs-"), "data.txt");
			fs.writeFileSync(file, "x");
			// The binding may throw synchronously or reject; either is fail-closed.
			const error = await failureOf((async () => readBoundedFileChecked(file, maxBytes))());
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain("maxBytes must be a non-negative 32-bit integer");
		},
	);
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readOptionalText } from "@oh-my-pi/pi-coding-agent/utils/optional-text";

describe("readOptionalText", () => {
	let temp: TempDir;

	beforeEach(() => {
		temp = TempDir.createSync("omp-optional-text-");
	});

	afterEach(() => {
		temp.removeSync();
	});

	it("reads a present file and returns undefined for a missing one", async () => {
		const file = path.join(temp.path(), "present.txt");
		await Bun.write(file, "contents\n");
		expect(await readOptionalText(file)).toBe("contents\n");
		expect(await readOptionalText(path.join(temp.path(), "missing.txt"))).toBeUndefined();
	});

	it("does not hide errors other than ENOENT", async () => {
		await expect(readOptionalText(temp.path())).rejects.toThrow();
	});
});

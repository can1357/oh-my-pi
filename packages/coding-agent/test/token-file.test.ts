import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ensureTokenFile } from "@oh-my-pi/pi-coding-agent/cli/token-file";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("ensureTokenFile", () => {
	test("concurrent first runs all return the token that ends up on disk", async () => {
		using tmp = TempDir.createSync("pi-token-file-race-");
		const file = path.join(tmp.path(), "nested", "auth-broker.token");

		const tokens = await Promise.all(Array.from({ length: 16 }, () => ensureTokenFile(file)));

		const onDisk = (await fs.readFile(file, "utf8")).trim();
		expect(new Set(tokens)).toEqual(new Set([onDisk]));
		expect(await fs.readdir(path.dirname(file))).toEqual(["auth-broker.token"]);
	});

	test("replaces a blank token file", async () => {
		using tmp = TempDir.createSync("pi-token-file-blank-");
		const file = path.join(tmp.path(), "auth-broker.token");
		await fs.writeFile(file, "\n");

		const token = await ensureTokenFile(file);

		expect(token).not.toBe("");
		expect((await fs.readFile(file, "utf8")).trim()).toBe(token);
	});
});

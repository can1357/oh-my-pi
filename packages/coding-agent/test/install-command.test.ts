import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";
import { looksLikeLocalPath } from "@oh-my-pi/pi-coding-agent/commands/install";
import { TempDir } from "@oh-my-pi/pi-utils";

test("routes install to management rather than treating it as a model prompt (#1496)", () => {
	expect(resolveCliArgv(["install", "./my-extension"])).toEqual({ argv: ["install", "./my-extension"] });
	expect(resolveCliArgv(["extensions"])).toEqual({ error: expect.stringContaining("is not a management command") });
	expect(resolveCliArgv(["extensions", "are", "not", "loading"])).toEqual({
		argv: ["launch", "extensions", "are", "not", "loading"],
	});
	expect(resolveCliArgv(["launch", "extensions"])).toEqual({ argv: ["launch", "extensions"] });
});

test.each([
	["./my-extension", true],
	["../sibling", true],
	[".", true],
	["/usr/local/share/ext", true],
	["~/extensions/foo", true],
	["C:\\extensions\\foo", true],
	["D:/extensions/foo", true],
	["@oh-my-pi/exa", false],
	["my-pkg@1.2.3", false],
	["name@marketplace", false],
])("classifies %s for local linking or installation", (spec, local) => {
	using dir = TempDir.createSync("@omp-install-");
	expect(looksLikeLocalPath(spec, dir.path())).toBe(local);
});

test("only treats a bare name as local if its directory exists", async () => {
	using dir = TempDir.createSync("@omp-install-");
	await fs.mkdir(dir.join("vendored-ext"));
	expect(looksLikeLocalPath("vendored-ext", dir.path())).toBe(true);
	expect(looksLikeLocalPath("missing-pkg", dir.path())).toBe(false);
});

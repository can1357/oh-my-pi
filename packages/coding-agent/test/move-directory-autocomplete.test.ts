import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { buildDirectoryArgumentCompletions } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-completions";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";

describe("/move directory autocomplete", () => {
	let dir: TempDir;
	let originalProjectDir: string;
	const complete = buildDirectoryArgumentCompletions();
	const values = async (prefix: string) => (await complete(prefix))?.map(item => item.value) ?? null;

	beforeEach(async () => {
		originalProjectDir = getProjectDir();
		dir = TempDir.createSync("@omp-move-autocomplete-");
		await fs.mkdir(dir.join("project", "alpha"), { recursive: true });
		await fs.mkdir(dir.join("project", "beta"));
		await fs.mkdir(dir.join("sibling"));
		setProjectDir(dir.join("project"));
	});

	afterEach(async () => {
		setProjectDir(originalProjectDir);
		await dir.remove();
	});

	test("a directory named without a trailing separator completes the separator, not its first child", async () => {
		expect(await values("..")).toEqual(["../"]);
		expect(await values(".")).toEqual(["./"]);
		expect(await values("~")).toEqual(["~/"]);
		expect(await values("alpha/..")).toEqual(["alpha/../"]);
	});

	test("a trailing separator lists the directory's children", async () => {
		expect(await values("../")).toEqual(["./", "../sibling/"]);
		expect(await values("")).toEqual(["alpha/", "beta/"]);
	});

	test("absolute prefixes stay absolute", async () => {
		const absolute = `${dir.path().replaceAll("\\", "/")}/`;
		expect(await values(`${absolute}sib`)).toEqual([`${absolute}sibling/`]);
		expect(await values(absolute)).toEqual([`${absolute}project/`, `${absolute}sibling/`]);
	});

	test.if(process.platform === "win32")("a trailing backslash lists children on Windows", async () => {
		const absolute = dir.path().replaceAll("\\", "/");
		expect(await values(`${dir.path()}\\`)).toEqual([`${absolute}/project/`, `${absolute}/sibling/`]);
	});
});

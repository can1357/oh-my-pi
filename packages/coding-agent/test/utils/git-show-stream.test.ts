import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { git } from "../helpers/ucodingagen14";

describe("git show byte stream", () => {
	const repo = TempDir.createSync("@omp-git-show-stream-");
	const content = Buffer.from(`${Array.from({ length: 2_000 }, (_, index) => `line ${index} 🚀`).join("\n")}\n`);

	beforeAll(async () => {
		git(repo.path(), "init", "-q", "-b", "main");
		await Bun.write(repo.join("large.txt"), content);
		git(repo.path(), "add", "large.txt");
		git(repo.path(), "commit", "-q", "-m", "fixture");
	});
	afterAll(() => repo.remove());

	test.each([
		[undefined, content, false],
		[128, content.subarray(0, 128), true],
	])("returns the blob bounded by %p and reports truncation", async (limit, data, truncated) => {
		const result = await vcs.requireGit(repo.path()).showBlob("HEAD:large.txt", limit);
		expect(result.data).toEqual(data);
		expect(result.truncated).toBe(truncated);
	});
});

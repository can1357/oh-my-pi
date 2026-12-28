import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { resolveEvalUrlRoots } from "../../src/eval/backend";
import { createHelpers } from "../../src/eval/js/shared/helpers";
import type { ToolSession } from "../../src/tools";

/**
 * The eval helpers (`read`/`write`) must substitute injected on-disk roots for internal-URL schemes.
 * Without it, `write("local://x.md")` hits a stdlib `path.resolve` that collapses `local://` to `local:/`,
 * creating a junk `local:` directory under the cwd instead of landing where `read local://x.md` resolves.
 */
function helpersIn(cwd: string, roots: Record<string, string>) {
	return createHelpers({
		cwd: () => cwd,
		env: new Map(),
		localRoots: () => roots,
		writeText: async (file, text) => {
			await Bun.write(file, text);
		},
		emitStatus: () => {},
	});
}

describe("eval js helpers internal-url resolution", () => {
	it("writes and reads local:// under the injected root, plain paths against the cwd", async () => {
		using tmp = TempDir.createSync("eval-helpers-local-");
		const root = path.join(tmp.path(), "local");
		const helpers = helpersIn(tmp.path(), { local: root });

		const written = await helpers.writeFile("local://notes/merge-map.md", "hello");
		expect(written).toBe(path.join(root, "notes", "merge-map.md"));
		expect(await helpers.read("local://notes/merge-map.md")).toBe("hello");
		// Regression: no literal `local:` directory created under the cwd.
		expect(await Bun.file(path.join(tmp.path(), "local:", "notes", "merge-map.md")).exists()).toBe(false);

		expect(await helpers.writeFile("foo/bar.txt", "bar")).toBe(path.join(tmp.path(), "foo", "bar.txt"));
		expect(await helpers.read("foo/bar.txt")).toBe("bar");
	});

	it("rejects traversal and schemes without an injected root", async () => {
		using tmp = TempDir.createSync("eval-helpers-guard-");
		const helpers = helpersIn(tmp.path(), { local: path.join(tmp.path(), "local") });
		await expect(helpers.writeFile("local://../escape.md", "x")).rejects.toThrow(/traversal|escapes/i);
		await expect(helpers.writeFile("memory://x.md", "x")).rejects.toThrow(/not supported/i);
		await expect(helpers.read("https://example.com/page")).rejects.toThrow(/not supported/i);
	});

	it("reads a spill local://<N>.log as its file's full text, with offset/limit selecting lines", async () => {
		using tmp = TempDir.createSync("eval-helpers-spill-");
		const root = path.join(tmp.path(), "local");
		const wide = "v".repeat(14_430);
		await Bun.write(path.join(root, "12.log"), `${wide}\nsecond\nthird\n`);
		await Bun.write(path.join(root, "120.log"), "other");
		const helpers = helpersIn(tmp.path(), { local: root });

		expect(helpers.hasRoot("local://12.log")).toBe(true);
		expect(await helpers.read("local://12.log")).toBe(`${wide}\nsecond\nthird\n`);
		expect(await helpers.read("local://12.log", { offset: 2, limit: 1 })).toBe("second");
	});

	it("selects no lines for zero and negative limits", async () => {
		using tmp = TempDir.createSync("eval-helpers-limit-");
		await Bun.write(path.join(tmp.path(), "lines.txt"), "one\ntwo\nthree\n");
		const helpers = helpersIn(tmp.path(), {});

		expect(await helpers.read("lines.txt", { limit: -1 })).toBe("");
		expect(await helpers.read("lines.txt", { offset: 2, limit: -1 })).toBe("");
		expect(await helpers.read("lines.txt", { limit: 0 })).toBe("");
		expect(await helpers.read("lines.txt", { limit: 1 })).toBe("one");
	});

	it("serves a session's spills from the local:// root its artifacts dir implies", async () => {
		using tmp = TempDir.createSync("eval-helpers-session-spills-");
		await Bun.write(path.join(tmp.path(), "local", "12.log"), "spill text");
		const session = { cwd: tmp.path(), getArtifactsDir: () => tmp.path() } as unknown as ToolSession;
		expect(await helpersIn(tmp.path(), resolveEvalUrlRoots(session)).read("local://12.log")).toBe("spill text");
	});
});

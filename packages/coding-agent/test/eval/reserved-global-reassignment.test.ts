import { describe, expect, it } from "bun:test";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

describe("JsRuntime reserved global reassignment", () => {
	const rt = sharedJsRuntime("reserved-global-reassignment");

	it("retains a user reassignment of a reserved global across cells", async () => {
		await rt().run('var fs = await import("node:fs/promises");', undefined, collectHooks().hooks);
		expect(await rt().run("typeof fs.readFileSync;", undefined, collectHooks().hooks)).toBe("undefined");
	});
});

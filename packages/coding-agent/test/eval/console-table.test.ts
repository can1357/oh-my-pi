import { describe, expect, it } from "bun:test";
import { collectHooks, sharedJsRuntime } from "../helpers/codingagen-11";

describe("console.table bridge", () => {
	const rt = sharedJsRuntime("console-table-test");
	async function table(code: string) {
		const collected = collectHooks();
		await rt().run(code, undefined, collected.hooks);
		return { text: collected.texts.join(""), texts: collected.texts, displays: collected.displays };
	}

	it("renders an ASCII table on text output plus a table view with numeric columns flagged", async () => {
		const { text, texts, displays } = await table(
			"console.table([{ name: 'Ada', score: -1.5e3 }, { name: 'Linus', score: NaN }, { name: 'Grace' }]);",
		);
		expect(texts).toHaveLength(1);
		// Box-drawing frame proves we routed through node:console.Console, not util.inspect.
		expect(text).toContain("┌");
		expect(text).toContain("(index)");
		expect(text.endsWith("\n")).toBe(true);
		expect(displays).toHaveLength(1);
		const [output] = displays;
		if (output?.type !== "view") throw new Error("expected a table view");
		expect(text).toContain(output.text);
		expect(output.view).toEqual({
			kind: "table",
			columns: [{ head: "", numeric: true }, { head: "name" }, { head: "score", numeric: true }],
			rows: [
				["0", "Ada", "-1500"],
				["1", "Linus", "NaN"],
				["2", "Grace", ""],
			],
		});
	});

	it("emits no view when the data is not tabular", async () => {
		expect(await table("console.table(5);")).toMatchObject({ text: "5\n", displays: [] });
	});

	it("honors the optional columns filter", async () => {
		const { text } = await table("console.table([{ name: 'Ada', age: 36, secret: 'hidden' }], ['name']);");
		expect(text).toContain("Ada");
		for (const hidden of ["secret", "hidden", "age"]) expect(text).not.toContain(hidden);
	});
});

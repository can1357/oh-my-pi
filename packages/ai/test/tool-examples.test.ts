import { describe, expect, it } from "bun:test";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { renderToolExamples } from "../src/dialect/examples";
import type { InbandTool } from "../src/dialect/types";

function render(name: string, examples: InbandTool["examples"], intentField?: string): string {
	return renderToolExamples({ name, description: "", parameters: { type: "object" }, examples }, intentField);
}

describe("renderToolExamples", () => {
	it("renders call examples as Python keyword calls", () => {
		const rendered = render("find", [
			{
				caption: "Find files",
				call: { paths: ["src/**/*.ts"] },
			},
		]);
		expect(rendered).toContain("<examples>");
		expect(rendered).toContain("# Find files");
		expect(rendered).toContain('find(paths=["src/**/*.ts"])');
		expect(rendered).toContain("</examples>");
	});

	it("renders Python literals for booleans, null, numbers, and nested objects", () => {
		const rendered = render("irc", [
			{
				caption: "Broadcast",
				call: { op: "send", opts: { all: true, from: null }, limit: 5 },
			},
		]);
		expect(rendered).toContain('irc(op="send", opts={"all": True, "from": None}, limit=5)');
	});

	it("renders multiline string args as verbatim triple-quoted blocks", () => {
		const rendered = render("edit", [
			{ caption: "Patch", call: { path: "a.py", input: "[a.py#A1B2]\nPUT 1.=1:\n+x = 1\n" } },
		]);
		expect(rendered).toContain('edit(path="a.py", input="""[a.py#A1B2]\nPUT 1.=1:\n+x = 1\n""")');
	});

	it("falls back to escaped literals when multiline content collides with the fence", () => {
		const rendered = render("write", [
			{ caption: "Fence collision", call: { path: "a.py", content: 'a = """doc"""\nb = 2' } },
		]);
		expect(rendered).toContain('write(path="a.py", content="a = \\"\\"\\"doc\\"\\"\\"\\nb = 2")');
	});

	it("renders a sole string argument as the bare value", () => {
		const rendered = render(
			"bash",
			[{ caption: "Count lines", call: { command: "wc -l src/*.ts | sort -n" } }],
			INTENT_FIELD,
		);
		// Payload stays bare; the required intent field rides on the envelope.
		expect(rendered).toContain(`<example ${INTENT_FIELD}="…">\nwc -l src/*.ts | sort -n\n</example>`);
		expect(rendered).not.toContain("bash(");
	});

	it("keeps call syntax when the sole argument is not a string", () => {
		expect(render("glob", [{ call: { paths: ["src/**/*.ts"] } }])).toContain('glob(paths=["src/**/*.ts"])');
	});

	it("returns empty string for empty examples", () => {
		expect(render("find", [])).toBe("");
	});

	it("renders compare examples with WRONG and RIGHT", () => {
		const rendered = render("find", [
			{
				caption: "Avoid broad scans",
				bad: { paths: ["**/*.ts"] },
				good: { paths: ["src/**/*.ts"] },
			},
		]);
		expect(rendered).toContain("WRONG:");
		expect(rendered).toContain("RIGHT:");
		expect(rendered).toContain('find(paths=["**/*.ts"])');
		expect(rendered).toContain('find(paths=["src/**/*.ts"])');
	});

	it("injects the intent-field placeholder when intentField is provided", () => {
		const rendered = render(
			"find",
			[
				{
					caption: "Find files",
					call: { paths: ["src/**/*.ts"] },
				},
			],
			INTENT_FIELD,
		);
		expect(rendered).toContain(`${INTENT_FIELD}="…"`);
		// Placeholder leads the args, matching schema-injection order.
		expect(rendered.indexOf(`${INTENT_FIELD}=`)).toBeLessThan(rendered.indexOf("paths="));
	});

	it("omits the intent-field placeholder when intentField is undefined", () => {
		expect(render("find", [{ caption: "Find files", call: { paths: ["src/**/*.ts"] } }])).not.toContain(
			`${INTENT_FIELD}=`,
		);
	});
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "./helpers/Ucodingagen27";

let temp: TempDir;
let session: ToolSession;

beforeEach(() => {
	resetSettingsForTest();
	temp = TempDir.createSync("omp-edit-hashline-boundary-");
	session = toolSession(temp.path(), {
		settings: Settings.isolated({ "edit.enforceSeenLines": false }),
	});
});

afterEach(async () => {
	resetSettingsForTest();
	await temp.remove();
});

async function apply(name: string, source: string, operation: string) {
	const target = path.join(temp.path(), name);
	await Bun.write(target, source);
	const tag = getEditStore(session).recordSnapshot(target, source);
	const result = await new EditTool(session, "hashline").execute(name, {
		input: `[${name}#${tag}]\n${operation}`,
	});
	return { result, output: resultText(result), persisted: await Bun.file(target).text() };
}

describe("hashline boundary placement parse checks", () => {
	test("applies a Python replacement with a warning when neither boundary placement parses", async () => {
		// The decorator makes the function header essential to the parse.
		const source = "@decorator\ndef greet(name):\n    return name\n";
		const { result, output, persisted } = await apply("example.py", source, "PUT 2.=2:\n+def greet(name, greeting)");

		expect(result.isError).not.toBe(true);
		expect(persisted).toBe("@decorator\ndef greet(name, greeting)\n    return name\n");
		expect(output).toContain("Tree-sitter parsed this file before the edit");
		expect(output).toContain("parser limitation");
		expect(output).not.toContain("body indentation does not establish");
	});

	test.each([
		["PUT 1.=1:\n+from example import alpha, beta, gamma", "PUT <1:"],
		["PUT 4.=4:\n+from example import alpha, beta, gamma", "PUT >4:"],
	])("names the only import boundary placement that parses: %s", async (operation, form) => {
		const source = "from example import (\n    alpha,\n    beta,\n)\n";
		const { result, output, persisted } = await apply("example.py", source, operation);

		expect(result.isError).toBe(true);
		expect(persisted).toBe(source);
		expect(output).toContain(`use \`${form}\``);
		expect(output).not.toContain("body indentation does not establish");
	});

	test("applies a Rust replacement with a warning when neither boundary placement parses", async () => {
		const source = "fn f() {\n\tif a {\n\t\treturn;\n\t}\n\tlet lead = old1();\n}\n";
		const { result, output, persisted } = await apply(
			"example.rs",
			source,
			"PUT 4.=5:\n+\t\tcompute(;\n+\t\tstore();",
		);

		expect(result.isError).not.toBe(true);
		expect(persisted).toBe("fn f() {\n\tif a {\n\t\treturn;\n\t\tcompute(;\n\t\tstore();\n}\n");
		expect(output).toContain("Tree-sitter parsed this file before the edit");
		expect(output).toContain("parser limitation");
		expect(output).not.toContain("body indentation does not establish");
	});

	test("keeps the placement rejection when both Rust boundary placements parse differently", async () => {
		const source = "fn f() {\n\tif a {\n\t\treturn;\n\t}\n\tlet lead = old1();\n}\n";
		const { result, output, persisted } = await apply(
			"example.rs",
			source,
			"PUT 4.=5:\n+\t\tcompute();\n+\t\tstore();",
		);

		expect(result.isError).toBe(true);
		expect(persisted).toBe(source);
		expect(output).toContain("body indentation does not establish");
	});

	test("rejects a batched import replacement when the placement search hits its limit", async () => {
		const block = "from example import (\n    alpha,\n    beta,\n)\n";
		const source = block.repeat(6);
		const operation = Array.from(
			{ length: 6 },
			(_, index) => `PUT ${(index + 1) * 4}.=${(index + 1) * 4}:\n+from example import alpha, beta, gamma`,
		).join("\n");
		const { result, output, persisted } = await apply("example.py", source, operation);

		expect(result.isError).toBe(true);
		expect(persisted).toBe(source);
		expect(output).toContain("search limit");
		expect(output).not.toContain("Tree-sitter parsed this file before the edit");
		expect(output).not.toContain("body indentation does not establish");
	});

	test("describes competing repairs on different groups separately", async () => {
		const source = "fn f() {\n\tif a {\n\t\tone();\n\t}\n\ttwo();\n}\n";
		const { result, output, persisted } = await apply(
			"example.rs",
			source,
			"PUT 4.=4:\n+\t\tthree();\nPUT 6.=6:\n+\tfour();\nPUT >6:\n+}",
		);

		expect(result.isError).toBe(true);
		expect(persisted).toBe(source);
		expect(output).toContain("Multiple different boundary fixes restore parsing");
		expect(output).toContain("`PUT 4.=4:`");
		expect(output).toContain("`PUT <4:`");
		expect(output).toContain("`PUT 6.=6:`");
		expect(output).toContain("`PUT <6:`");
		expect(output).not.toContain("body indentation does not establish");
	});

	test("checks suggested PUT >N: in the after slot before PUT <N+1:", async () => {
		const source = '{\n  "a": [\n    "x"\n  ],\n  "b": 1\n}\n';
		const { result, output, persisted } = await apply("example.json", source, 'PUT 4.=4:\n+  2,\nPUT <5:\n+  "d":');

		expect(result.isError).not.toBe(true);
		expect(persisted).toBe('{\n  "a": [\n    "x"\n  2,\n  "d":\n  "b": 1\n}\n');
		expect(output).toContain("Tree-sitter parsed this file before the edit");
		expect(output).not.toContain("PUT >4:");
	});

	test("accepts retrying the exact suggested PUT >N: beside PUT <N+1:", async () => {
		const source = '{\n  "a": [\n    "x"\n  ],\n  "b": 1\n}\n';
		const first = await apply("example.json", source, 'PUT 4.=4:\n+  "d":\nPUT <5:\n+  2,');

		expect(first.result.isError).toBe(true);
		expect(first.persisted).toBe(source);
		expect(first.output).toContain("line 4 stays (use `PUT >4:`)");

		const retry = await apply("example.json", source, 'PUT >4:\n+  "d":\nPUT <5:\n+  2,');

		expect(retry.result.isError).not.toBe(true);
		expect(retry.persisted).toBe('{\n  "a": [\n    "x"\n  ],\n  "d":\n  2,\n  "b": 1\n}\n');
		expect(retry.output).not.toContain("Tree-sitter parsed this file before the edit");
	});

	test("checks suggested PUT <N: in the before slot in op order", async () => {
		const source = "const o = {\n  a: 1,\n};\n";
		const { result, output, persisted } = await apply("example.ts", source, "PUT 3.=3:\n+  2,\nPUT <3:\n+  c:");

		expect(result.isError).not.toBe(true);
		expect(persisted).toBe("const o = {\n  a: 1,\n  c:\n  2,\n");
		expect(output).toContain("Tree-sitter parsed this file before the edit");
		expect(output).not.toContain("PUT <3:");
	});
});

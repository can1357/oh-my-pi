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
});

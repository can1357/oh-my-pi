import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import {
	astEditToolDetailsSchema,
	bashToolDetailsSchema,
	createTools,
	editToolDetailsSchema,
	evalToolDetailsSchema,
	readToolDetailsSchema,
	writeToolDetailsSchema,
} from "@oh-my-pi/pi-coding-agent/tools";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("details-validators");

type DetailsSchema = (data: unknown) => unknown;

async function runTool(name: string, args: Record<string, unknown>): Promise<unknown> {
	const queue = new ToolChoiceQueue();
	const session = sandbox.session(
		{ "tools.commands": false, "edit.mode": "replace", "edit.enforceSeenLines": false },
		{
			getToolChoiceQueue: () => queue,
			buildToolChoice: () => ({ type: "tool" as const, name: "resolve" }),
			steer: () => {},
		},
	);
	const tool = (await createTools(session, [name])).find(entry => entry.name === name);
	if (!tool) throw new Error(`missing ${name} tool`);
	const result = await tool.execute(`call-${name}`, args);
	expect(result.isError).not.toBe(true);
	return result.details;
}

function expectAccepted(schema: DetailsSchema, details: unknown): void {
	expect(details).toBeDefined();
	const validated = schema(details);
	if (validated instanceof type.errors) throw new Error(validated.summary);
	expect(validated).toEqual(details);
}

describe("tool details validators", () => {
	it("accept the details of a real read", async () => {
		await Bun.write(path.join(sandbox.dir(), "a.txt"), "alpha\nbeta\n");
		expectAccepted(readToolDetailsSchema, await runTool("read", { path: "a.txt" }));
	});

	it("accept the details of a real write", async () => {
		expectAccepted(writeToolDetailsSchema, await runTool("write", { path: "b.txt", content: "written\n" }));
	});

	it("accept the details of a real edit", async () => {
		await Bun.write(path.join(sandbox.dir(), "c.txt"), "old line\n");
		expectAccepted(
			editToolDetailsSchema,
			await runTool("edit", { path: "c.txt", old_string: "old", new_string: "new" }),
		);
	});

	it("accept the details of a real ast_edit", async () => {
		await Bun.write(path.join(sandbox.dir(), "d.ts"), "legacyWrap(x, value);\n");
		expectAccepted(
			astEditToolDetailsSchema,
			await runTool("ast_edit", {
				ops: [{ pat: "legacyWrap($A, $B)", out: "modernWrap($A, $B)" }],
				paths: ["d.ts"],
			}),
		);
	});

	it("accept the details of a real bash run", async () => {
		expectAccepted(bashToolDetailsSchema, await runTool("bash", { command: "printf hello" }));
	});

	it("accept the details of a real eval cell", async () => {
		expectAccepted(
			evalToolDetailsSchema,
			await runTool("eval", { language: "js", code: "log('status'); print(1 + 1)" }),
		);
	});

	it.skipIf(!PYTHON_INTEGRATION)("accept the details of a real python eval cell", async () => {
		const details = await runTool("eval", {
			language: "py",
			code: 'write("py-out.txt", "from python\\n")\nprint("python says " + str(6 * 7))',
		});
		expectAccepted(evalToolDetailsSchema, details);
		expect(details).toMatchObject({
			language: "python",
			languages: ["python"],
			cells: [
				{
					language: "python",
					output: "python says 42",
					status: "complete",
					exitCode: 0,
					statusEvents: [{ op: "write", path: "py-out.txt", chars: 12 }],
				},
			],
		});
	});

	it.each<[string, DetailsSchema, unknown]>([
		["read", readToolDetailsSchema, { resolvedPath: 42 }],
		["write", writeToolDetailsSchema, { touchesNoFiles: "yes" }],
		["edit", editToolDetailsSchema, { diff: ["-a", "+b"] }],
		[
			"ast_edit",
			astEditToolDetailsSchema,
			{ totalReplacements: 1, filesTouched: 1, filesSearched: 1, applied: "no", limitReached: false },
		],
		["bash", bashToolDetailsSchema, { exitCode: "3" }],
		["eval", evalToolDetailsSchema, { cells: [{ index: 0, code: "", output: "", status: "done" }] }],
	])("reject malformed %s details", (_name, schema, details) => {
		expect(schema(details)).toBeInstanceOf(type.errors);
	});
});

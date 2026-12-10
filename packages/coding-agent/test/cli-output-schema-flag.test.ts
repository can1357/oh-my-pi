import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resolveOutputSchema } from "@oh-my-pi/pi-coding-agent/cli/output-schema";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

describe("--output-schema value resolution", () => {
	let tempDir: TempDir;
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-output-schema-");
	});
	afterAll(async () => {
		await tempDir.remove();
	});

	const resolve = (value: string, interactive = false) =>
		resolveOutputSchema(parseArgs(["--output-schema", value, "-p", "hi"]), interactive, false);

	it("reads inline JSON when the value starts with { and a file path otherwise", async () => {
		expect(await resolve(`  ${JSON.stringify(SCHEMA)}\n`)).toEqual(SCHEMA);
		const file = tempDir.join("schema.json");
		await Bun.write(file, JSON.stringify(SCHEMA));
		expect(await resolve(file)).toEqual(SCHEMA);
	});

	it.each([
		["malformed inline JSON", () => "{not json", "--output-schema: invalid JSON"],
		["a missing file", () => "/nonexistent/schema.json", "--output-schema: cannot read"],
		["a file that is not JSON", () => "NOT_JSON_FILE", "--output-schema: invalid JSON"],
		["a schema no result can satisfy", () => '{"type":"nonsense"}', "--output-schema: invalid output schema"],
		["a schema that constrains nothing", () => "TRUE_FILE", "does not constrain"],
	])("reports %s as a usage error", async (_name, value, message) => {
		let input = value();
		if (input === "NOT_JSON_FILE" || input === "TRUE_FILE") {
			const file = tempDir.join(`${input}.json`);
			await Bun.write(file, input === "TRUE_FILE" ? "true" : "plain text");
			input = file;
		}
		const outcome = resolve(input);
		await expect(outcome).rejects.toBeInstanceOf(CliUsageError);
		await expect(outcome).rejects.toThrow(message);
	});

	it("refuses an interactive launch", async () => {
		await expect(resolve(JSON.stringify(SCHEMA), true)).rejects.toThrow("requires a headless run");
	});

	it("refuses --output-schema-mode without --output-schema", async () => {
		await expect(
			resolveOutputSchema(parseArgs(["--output-schema-mode", "strict", "-p", "hi"]), false, false),
		).rejects.toThrow("requires --output-schema");
	});
});

describe("--output-schema session options", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-output-schema-session-");
		authStorage = createInMemoryAuthStorage();
	});
	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	const build = (argv: string[], outputSchema?: unknown) =>
		buildSessionOptions(
			parseArgs([...argv, "-p", "hi"]),
			[],
			SessionManager.inMemory(tempDir.path()),
			new ModelRegistry(authStorage, tempDir.join("models.yml")),
			Settings.isolated(),
			undefined,
			undefined,
			outputSchema,
		);

	it("makes the session strict unless --output-schema-mode says otherwise", async () => {
		const flag = ["--output-schema", JSON.stringify(SCHEMA)];
		expect((await build(flag, SCHEMA)).outputSchemaMode).toBe("strict");
		expect((await build([...flag, "--output-schema-mode", "permissive"], SCHEMA)).outputSchemaMode).toBe(
			"permissive",
		);
	});

	it("leaves a run without the flag free of the yield requirement", async () => {
		const options = await build([]);
		expect(options.outputSchema).toBeUndefined();
		expect(options.requireYieldTool).toBeUndefined();
	});
});

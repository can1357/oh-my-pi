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
	const resolve = (value: string, interactive = false) =>
		resolveOutputSchema(parseArgs(["--output-schema", value, "-p", "hi"]), interactive, false);

	it("reads inline JSON, surrounding whitespace included", async () => {
		expect(await resolve(`  ${JSON.stringify(SCHEMA)}\n`)).toEqual(SCHEMA);
	});

	it.each([
		["malformed inline JSON", "{not json", "--output-schema: invalid JSON"],
		["a missing file", "/nonexistent/schema.json", "--output-schema: cannot read"],
	])("reports %s as a usage error", async (_name, value, message) => {
		const outcome = resolve(value);
		await expect(outcome).rejects.toBeInstanceOf(CliUsageError);
		await expect(outcome).rejects.toThrow(message);
	});

	it("reports a schema that constrains nothing as a usage error", async () => {
		using temp = TempDir.createSync("cli-output-schema-");
		await Bun.write(temp.join("true.json"), "true");
		await expect(resolve(temp.join("true.json"))).rejects.toThrow("does not constrain");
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

describe("a missing value for an --output-schema flag", () => {
	it.each([
		[["--output-schema"], "--output-schema requires"],
		[["--output-schema", "--print"], "--output-schema requires"],
		[["--output-schema-mode"], "--output-schema-mode requires"],
		[["--output-schema-mode", "--print"], "--output-schema-mode requires"],
	])("is reported as an invalid flag value for %p", (argv, message) => {
		expect(parseArgs(argv).invalidFlagValues).toEqual([expect.stringContaining(message)]);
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
			new ModelRegistry(authStorage, tempDir.join("models.yml"), { cacheDbPath: ":memory:" }),
			Settings.isolated(),
			undefined,
			undefined,
			outputSchema,
		);

	it("makes the session strict unless --output-schema-mode says otherwise", async () => {
		expect((await build([], SCHEMA)).outputSchemaMode).toBe("strict");
		expect((await build(["--output-schema-mode", "permissive"], SCHEMA)).outputSchemaMode).toBe("permissive");
	});

	it("leaves a run without the flag free of the yield requirement", async () => {
		expect((await build([])).requireYieldTool).not.toBe(true);
	});
});

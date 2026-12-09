import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs, validateOutputSchemaLaunch } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resolveOutputSchema } from "@oh-my-pi/pi-coding-agent/cli/output-schema";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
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

	it("reads inline JSON when the value starts with { and a file path otherwise", async () => {
		expect(await resolveOutputSchema(`  ${JSON.stringify(SCHEMA)}\n`)).toEqual(SCHEMA);
		const file = tempDir.join("schema.json");
		await Bun.write(file, JSON.stringify(SCHEMA));
		expect(await resolveOutputSchema(file)).toEqual(SCHEMA);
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
		const error = await resolveOutputSchema(input).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(CliUsageError);
		expect((error as CliUsageError).message).toContain(message);
	});
});

describe("--output-schema launch shape", () => {
	const args = parseArgs(["--output-schema", "{}", "-p", "hi"]);

	it("accepts a headless text or json run", () => {
		expect(() => validateOutputSchemaLaunch(args, false, false)).not.toThrow();
	});

	it.each([
		["interactive", true, false],
		["rpc, rpc-ui or acp", false, true],
	])("refuses %s launches", (_name, interactive, protocol) => {
		expect(() => validateOutputSchemaLaunch(args, interactive, protocol)).toThrow(CliUsageError);
	});

	it("refuses --output-schema-mode without --output-schema", () => {
		expect(() =>
			validateOutputSchemaLaunch(parseArgs(["--output-schema-mode", "strict", "-p", "hi"]), false, false),
		).toThrow("requires --output-schema");
	});
});

describe("--output-schema session options", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-output-schema-session-");
		authStorage = createInMemoryAuthStorage();
	});
	afterAll(async () => {
		await session?.dispose();
		authStorage.close();
		await tempDir.remove();
	});

	it("makes --no-tools leave exactly the yield tool", async () => {
		const settings = Settings.isolated();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const args = parseArgs([
			"--no-tools",
			"--output-schema",
			JSON.stringify(SCHEMA),
			"--output-schema-mode",
			"strict",
			"-p",
			"hi",
		]);
		const options = await buildSessionOptions(
			args,
			[],
			sessionManager,
			modelRegistry,
			settings,
			undefined,
			undefined,
			SCHEMA,
		);
		expect(options).toMatchObject({ outputSchema: SCHEMA, outputSchemaMode: "strict", requireYieldTool: true });
		({ session } = await createAgentSession({
			...options,
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			skipPythonPreflight: true,
		}));
		expect(session.getEnabledToolNames()).toEqual(["yield"]);
	});

	it("leaves the session options untouched without the flag", async () => {
		const options = await buildSessionOptions(
			parseArgs(["-p", "hi"]),
			[],
			SessionManager.inMemory(tempDir.path()),
			new ModelRegistry(authStorage, tempDir.join("models.yml")),
			Settings.isolated(),
		);
		expect(options.outputSchema).toBeUndefined();
		expect(options.requireYieldTool).toBeUndefined();
	});
});

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseArgs, validateOutputSchemaLaunch } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resolveOutputSchema } from "@oh-my-pi/pi-coding-agent/cli/output-schema";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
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
		expect(await resolveOutputSchema(`  ${JSON.stringify(SCHEMA)}\n`, tempDir.path())).toEqual(SCHEMA);
		const file = tempDir.join("schema.json");
		await Bun.write(file, JSON.stringify(SCHEMA));
		expect(await resolveOutputSchema(file, tempDir.path())).toEqual(SCHEMA);
	});

	it("accepts a $ref with sibling keys that the yield tool inlines", async () => {
		const schema = {
			type: "object",
			$defs: { name: { type: "string" } },
			properties: { a: { $ref: "#/$defs/name", description: "the name" } },
			required: ["a"],
		};
		expect(await resolveOutputSchema(JSON.stringify(schema), tempDir.path())).toEqual(schema);
	});

	it("reads a relative schema path from the given launch directory, not the process directory", async () => {
		await Bun.write(tempDir.join("relative-schema.json"), JSON.stringify(SCHEMA));
		expect(await resolveOutputSchema("relative-schema.json", tempDir.path())).toEqual(SCHEMA);
		await expect(resolveOutputSchema("relative-schema.json", tempDir.join("elsewhere"))).rejects.toThrow(
			"file not found",
		);
	});

	it.each([
		["malformed inline JSON", () => "{not json", "--output-schema: invalid JSON"],
		["a missing file", () => "/nonexistent/schema.json", "--output-schema: cannot read"],
		["a file that is not JSON", () => "NOT_JSON_FILE", "--output-schema: invalid JSON"],
		["a schema no result can satisfy", () => '{"type":"nonsense"}', "--output-schema: invalid output schema"],
		["a schema that constrains nothing", () => "TRUE_FILE", "does not constrain"],
		[
			"a schema with a $ref the yield tool cannot resolve",
			() => '{"type":"object","properties":{"a":{"$ref":"#/$defs/missing"}}}',
			"cannot enforce this schema",
		],
	])("reports %s as a usage error", async (_name, value, message) => {
		let input = value();
		if (input === "NOT_JSON_FILE" || input === "TRUE_FILE") {
			const file = tempDir.join(`${input}.json`);
			await Bun.write(file, input === "TRUE_FILE" ? "true" : "plain text");
			input = file;
		}
		const outcome = resolveOutputSchema(input, tempDir.path());
		await expect(outcome).rejects.toBeInstanceOf(CliUsageError);
		await expect(outcome).rejects.toThrow(message);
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
	const sessions: AgentSession[] = [];
	beforeAll(async () => {
		tempDir = await TempDir.create("cli-output-schema-session-");
		authStorage = createInMemoryAuthStorage();
	});
	afterAll(async () => {
		for (const session of sessions) await session.dispose();
		authStorage.close();
		await tempDir.remove();
	});

	async function openSession(
		...argv: string[]
	): Promise<{ options: CreateAgentSessionOptions; session: AgentSession }> {
		const settings = Settings.isolated();
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const options = await buildSessionOptions(
			parseArgs([...argv, "--output-schema", JSON.stringify(SCHEMA), "--output-schema-mode", "strict", "-p", "hi"]),
			[],
			sessionManager,
			modelRegistry,
			settings,
			undefined,
			undefined,
			SCHEMA,
		);
		const { session } = await createAgentSession({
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
		});
		sessions.push(session);
		return { options, session };
	}

	it("makes the session strict unless --output-schema-mode says otherwise", async () => {
		const open = (...argv: string[]) =>
			buildSessionOptions(
				parseArgs([...argv, "--output-schema", JSON.stringify(SCHEMA), "-p", "hi"]),
				[],
				SessionManager.inMemory(tempDir.path()),
				new ModelRegistry(authStorage, tempDir.join("models.yml")),
				Settings.isolated(),
				undefined,
				undefined,
				SCHEMA,
			);
		expect((await open()).outputSchemaMode).toBe("strict");
		expect((await open("--output-schema-mode", "permissive")).outputSchemaMode).toBe("permissive");
	});

	it("makes --no-tools leave exactly the yield tool", async () => {
		const { options, session } = await openSession("--no-tools");
		expect(options).toMatchObject({ outputSchema: SCHEMA, outputSchemaMode: "strict", requireYieldTool: true });
		expect(session.getEnabledToolNames()).toEqual(["yield"]);
	});

	it.each([
		["--tools read", ["--tools", "read"]],
		["--no-tools --tools read", ["--no-tools", "--tools", "read"]],
	])("adds yield to the tools %s names", async (_name, argv) => {
		const { session } = await openSession(...argv);
		expect(session.getEnabledToolNames()).toContain("yield");
		expect(session.getEnabledToolNames()).toContain("read");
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

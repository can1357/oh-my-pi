import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as sessionAdvisors from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

let tempDir: string;
let authStorage: AuthStorage;

beforeEach(() => {
	tempDir = path.join(os.tmpdir(), `pi-advisor-tool-availability-${Snowflake.next()}`);
	fs.mkdirSync(tempDir, { recursive: true });
	authStorage = createInMemoryAuthStorage();
});

afterEach(() => {
	authStorage.close();
	fs.rmSync(tempDir, { recursive: true, force: true });
});

function requireTool(tools: readonly AgentTool[], name: string): AgentTool {
	const tool = tools.find(entry => entry.name === name);
	if (!tool) throw new Error(`expected ${name} in [${tools.map(entry => entry.name).join(", ")}]`);
	return tool;
}

function schemaText(tool: AgentTool): string {
	const parameters = tool.parameters as { toJsonSchema(): unknown };
	return JSON.stringify(parameters.toJsonSchema());
}

async function outcomeText(tool: AgentTool): Promise<string> {
	try {
		const result = await tool.execute("advisor-service", {
			command: "true",
			name: "advisor web",
		} as never);
		return result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

// An advisor granted bash must be able to launch services when the primary does
// not have bash, and must not advertise tools only the primary has.
test("advisor tool availability follows that advisor's grant, not the primary", async () => {
	const RealSessionAdvisors = sessionAdvisors.SessionAdvisors;
	let factory: sessionAdvisors.AdvisorToolFactory | undefined;
	const advisorsSpy = spyOn(sessionAdvisors, "SessionAdvisors").mockImplementation(function (
		host: sessionAdvisors.SessionAdvisorsHost,
		options: sessionAdvisors.SessionAdvisorsOptions,
	) {
		factory = options.tools;
		return new RealSessionAdvisors(host, options);
	} as never);
	let session: AgentSession;
	try {
		({ session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), { cacheDbPath: ":memory:" }),
			settings: Settings.isolated({
				"launch.enabled": true,
				"find.enabled": "on",
				"bashInterceptor.enabled": false,
			}),
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read", "bash", "wait", "find"],
		}));
	} finally {
		advisorsSpy.mockRestore();
	}
	try {
		await session.setActiveToolsByName(["read"]);
		const primaryActive = session.getActiveToolNames();
		expect(primaryActive).toContain("read");
		for (const name of ["bash", "wait", "find"]) expect(primaryActive).not.toContain(name);
		const primaryBash = session.getToolByName("bash")!;
		const rich = factory!.create(new Set(["bash", "task", "wait", "grep", "find", "lsp"]));
		const narrow = factory!.create(new Set(["bash", "task", "grep"]));
		expect(rich.tools.map(tool => tool.name)).not.toContain("lsp");
		const [richBash, richTask, richGrep] = ["bash", "task", "grep"].map(name => requireTool(rich.tools, name));
		const [narrowBash, narrowTask, narrowGrep] = ["bash", "task", "grep"].map(name =>
			requireTool(narrow.tools, name),
		);

		/** Every tool's grant-dependent surface, whatever the primary currently has active. */
		const expectGrants = () => {
			expect(schemaText(primaryBash)).not.toContain('"ready"');
			expect(primaryBash.description).not.toContain("Long-lived services");
			for (const bash of [richBash!, narrowBash!]) {
				expect(schemaText(bash)).toContain('"ready"');
				expect(bash.description).toContain("Long-lived services");
			}
			expect(richTask!.description).toContain("Call `wait`");
			expect(richGrep!.description).toContain("Behavior/unknown symbol → `find`");
			expect(narrowTask!.description).not.toContain("Call `wait`");
			expect(narrowGrep!.description).not.toContain("`find`");
		};
		expectGrants();

		const launch = await outcomeText(richBash!);
		expect(launch).toContain("Service name must be");
		expect(launch).not.toContain("Service launch is disabled");
		expect(narrow.createGrepTool?.({})?.description).not.toContain("`find`");
		expect(rich.createGrepTool?.({})?.description).toContain("Behavior/unknown symbol → `find`");

		await session.setActiveToolsByName(["read", "wait", "find"]);
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["wait", "find"]));
		expect(session.getActiveToolNames()).not.toContain("bash");
		expectGrants();
		await session.setActiveToolsByName(["read"]);
		expectGrants();
	} finally {
		await session!.dispose();
	}
}, 60_000);

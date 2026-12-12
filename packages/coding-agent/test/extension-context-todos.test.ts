import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession, discoverAuthStorage, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const PHASES: TodoPhase[] = [
	{ name: "Build", tasks: [{ content: "Parse receipts", status: "completed" }] },
	{ name: "Ship", tasks: [{ content: "Publish", status: "in_progress" }] },
];

describe("ExtensionContext todo phases", () => {
	let tempDir: string;
	let modelRegistry!: ModelRegistry;
	let authStorage!: AuthStorage;

	beforeAll(async () => {
		tempDir = path.join(os.tmpdir(), `pi-ext-context-todos-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await discoverAuthStorage(tempDir);
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	it("commits a phased list that persists, reads back, and reaches the selected todo backend", async () => {
		let readBack: TodoPhase[] | undefined;
		const mirrored = Promise.withResolvers<TodoPhase[]>();
		const extension: ExtensionFactory = pi => {
			pi.registerTodoBackend({ id: "tracker", replace: phases => mirrored.resolve(phases) });
			pi.on("session_start", (_event, ctx) => {
				ctx.commitTodoPhases(PHASES);
				readBack = ctx.getTodoPhases();
			});
		};
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "todo.backend": "tracker" }),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		try {
			await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
			expect(readBack).toEqual(PHASES);
			expect(session.getTodoPhases()).toEqual(PHASES);
			// A reload rebuilds the list from the session entries.
			expect(getLatestTodoPhasesFromEntries(session.sessionManager.getEntries())).toEqual(PHASES);
			expect(await mirrored.promise).toEqual(PHASES);
		} finally {
			await session.dispose();
		}
	});
});

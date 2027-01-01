import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { JobWidgetInputs } from "@oh-my-pi/pi-coding-agent/job-widgets/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { JobSnapshot } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

/** A command that needs a caption, with output talkative enough for a widget spec. */
const COMMAND = "cargo build --workspace 2>&1 | tee build.log";
const CRATES = 6;
const OUTPUT = Array.from({ length: CRATES }, (_, i) => `   Compiling crate-${i} v0.1.0\n`).join("");
/** A spec the registry validates and installs against {@link OUTPUT}. */
const SPEC = {
	title: "cargo build",
	rules: [{ from: "out", match: String.raw`^\s*Compiling `, count: "crates" }],
	blocks: [{ kind: "stat", items: [{ field: "crates", agg: "count", label: "crates" }] }],
};
const CAPTION = "Builds the workspace and logs it";

function bashWidgetInputs(): JobWidgetInputs {
	return {
		sources: () => [
			{
				id: "out",
				label: COMMAND,
				read: from => ({ start: from, end: OUTPUT.length, text: OUTPUT.slice(from), open: true }),
			},
		],
		brief: () => ({ kind: "bash", command: COMMAND }),
	};
}

/** Lets fire-and-forget widget work reach the model call. */
async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

/** Which widget request a system prompt opens. */
function requestKind(systemPrompt: string): string {
	if (systemPrompt.includes("live status widget")) return "widget";
	if (systemPrompt.includes("background shell command")) return "caption";
	return "other";
}

/** The job rows a `wait` progress update carries. */
function jobSnapshots(details: unknown): JobSnapshot[] {
	return details && typeof details === "object" && "jobs" in details && Array.isArray(details.jobs)
		? details.jobs
		: [];
}

describe("createAgentSession job widgets", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: string;
	let session: AgentSession | undefined;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	});

	afterAll(() => {
		authStorage.close();
	});

	afterEach(async () => {
		setSystemTime();
		await session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		removeSyncWithRetries(tempDir);
	});

	it.each([
		["sends no widget or caption request without a UI", false, {}, false],
		["writes the widget spec and caption with the widget model under a UI", true, {}, true],
		// A protocol client that renders `details.jobs[].widget` opts in through the setting.
		["writes them without a UI when async.widgets is set explicitly", false, { "async.widgets": true }, true],
	])("%s when wait snapshots a running job", async (_case, hasUI, overrides, modelWidgets) => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-job-widgets-${Snowflake.next()}-`));
		({ session } = await createAgentSession({
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: path.join(tempDir, "agent"),
			modelRegistry,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ modelRoles: { widget: "anthropic/claude-sonnet-4-5" }, ...overrides }),
			hasUI,
		}));
		const manager = session.asyncJobManager!;
		const requests: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const kind = requestKind(context.systemPrompt?.[0] ?? "");
			requests.push(kind);
			return createAssistantMessage(kind === "widget" ? JSON.stringify(SPEC) : `${CAPTION}.`);
		});
		const run = Promise.withResolvers<string>();
		const jobId = manager.register("bash", "build", async () => run.promise, {
			ownerId: "Main",
			widgetInputs: bashWidgetInputs(),
		});
		// Specs and captions are asked for only once a job has run a while.
		setSystemTime(Date.now() + 20_000);

		const tool = session.getToolByName("wait")!;
		const snapshots: JobSnapshot[] = [];
		// Each progress update carries the running job's snapshot. A model-written spec lands in a later one;
		// without one, the job finishes after the first so the wait returns.
		await tool.execute("wait", {}, undefined, update => {
			const snapshot = jobSnapshots(update.details)[0]!;
			snapshots.push(snapshot);
			if (!modelWidgets || snapshot.widget?.state === "live") run.resolve("done");
		});
		await settle();

		const job = manager.getJob(jobId)!;
		if (modelWidgets) {
			expect(requests.toSorted()).toEqual(["caption", "widget"]);
			expect(snapshots.at(-1)?.widget).toMatchObject({
				title: SPEC.title,
				state: "live",
				blocks: [{ kind: "stat", items: [{ label: "crates", text: String(CRATES) }] }],
			});
			expect(manager.widgets!.caption(job)).toBe(CAPTION);
		} else {
			expect(requests).toEqual([]);
			expect(snapshots.map(snapshot => snapshot.widget?.state)).toEqual(["fallback"]);
			expect(manager.widgets!.caption(job)).toBeUndefined();
		}
	});
});

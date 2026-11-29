import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const deliveryGuidance = "Results auto-deliver; NEVER poll.";
const releases: Array<() => void> = [];
let kit: LeanSessionKit;

const taskWrapper: ExtensionFactory = pi => {
	const parameters = type({ name: "string", task: "string" });
	pi.registerTool({
		name: "task",
		label: "Delegated inspection",
		description: "Inspect the named target through a native worker.",
		parameters,
		async execute(_id, args, _signal, _onUpdate, ctx) {
			if (!ctx.invokeTool) throw new Error("Native Task delegation is unavailable");
			return ctx.invokeTool(parameters.assert(args));
		},
	});
};

beforeEach(() => {
	kit = new LeanSessionKit("@pi-task-guidance-", { keys: ["mock"] });
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(async () => {
	for (const release of releases.splice(0)) release();
	for (const session of kit.sessions) {
		await Promise.all(session.asyncJobManager?.getAllJobs().map(job => job.promise) ?? []);
	}
	await kit[Symbol.asyncDispose]();
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

const text = (message: Pick<ToolResultMessage, "content">) =>
	message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
const taskResults = (messages: AgentMessage[]) =>
	messages.filter(
		(message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "task",
	);

async function harness(
	options: Partial<CreateAgentSessionOptions> = {},
	inline = "off",
	discover: typeof discoveryModule.discoverAgents = async () => ({
		agents: [{ name: "task", description: "Task worker", systemPrompt: "Worker", source: "bundled" }],
		projectAgentsDir: null,
	}),
) {
	const gate = Promise.withResolvers<void>();
	releases.push(gate.resolve);
	vi.spyOn(discoveryModule, "discoverAgents").mockImplementation(discover);
	vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
		await gate.promise;
		return {
			index: 0,
			id: options.id ?? "worker",
			agent: "task",
			agentSource: "bundled",
			task: "Inspect",
			assignment: "Inspect",
			exitCode: 0,
			output: "Finished",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		} satisfies SingleResult;
	});
	const mock = createMockModel({
		responses: [
			{
				content: ["first", "second"].map(id => ({
					type: "toolCall" as const,
					id,
					name: "task",
					arguments: { agent: "task", name: id, task: "Inspect" },
				})),
				stopReason: "toolUse",
			},
			{ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" },
		],
	});
	const session = await kit.start({
		model: mock,
		settings: Settings.isolated({
			"async.enabled": true,
			"task.batch": false,
			inlineToolDescriptors: inline,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
		}),
		toolNames: ["task", "wait"],
		...options,
	});
	const requests: Array<Pick<Context, "messages" | "systemPrompt"> & { taskDescription: string }> = [];
	session.agent.streamFn = (model, context, streamOptions) => {
		requests.push({
			messages: structuredClone(context.messages),
			systemPrompt: context.systemPrompt?.slice(),
			taskDescription: context.tools?.find(tool => tool.name === "task")?.description ?? "",
		});
		return mock.stream(model, context, streamOptions);
	};
	return { session, requests, mock };
}

it("overlaps task agent discovery with session startup and advertises the resumed project's agents", async () => {
	const project = kit.dir.join("project");
	const sessionManager = SessionManager.inMemory(project);
	const extensionRoots: EffectiveExtensionRoots = {
		explicit: ["./extension"],
		mode: "merge",
		configured: ["./configured-extension"],
		configuredLevel: "project",
	};
	const discovered: discoveryModule.DiscoveryResult = {
		agents: [{ name: "task", description: "Resumed project worker", systemPrompt: "Worker", source: "project" }],
		projectAgentsDir: null,
	};
	const scan = Promise.withResolvers<discoveryModule.DiscoveryResult>();
	releases.push(() => scan.resolve(discovered));
	const startupEvents: Array<string | { cwd: string; effectiveRoots?: EffectiveExtensionRoots }> = [];
	const setAdditionalDirectories = sessionManager.setAdditionalDirectories.bind(sessionManager);
	vi.spyOn(sessionManager, "setAdditionalDirectories").mockImplementation(directories => {
		startupEvents.push("workspace directories");
		scan.resolve(discovered);
		return setAdditionalDirectories(directories);
	});

	const { session } = await harness(
		{
			sessionManager,
			additionalDirectories: [path.join(project, "workspace")],
			extensionRoots: () => extensionRoots,
			toolNames: ["TASK", "wait"],
		},
		"off",
		(cwd, _home, effectiveRoots) => {
			startupEvents.push({ cwd, effectiveRoots });
			return scan.promise;
		},
	);

	expect(startupEvents).toEqual([{ cwd: project, effectiveRoots: extensionRoots }, "workspace directories"]);
	expect(session.getToolByName("task")?.description).toContain("Resumed project worker");
});

describe("SDK async task guidance", () => {
	it("preserves the native lifecycle contract through a wrapper with its own input schema", async () => {
		const { session, requests } = await harness({
			systemPrompt: "Inspect the requested files.",
			extensions: [taskWrapper],
		});
		await session.prompt("Delegate two independent inspections");
		const [first, second] = taskResults(requests[1].messages).map(text);
		expect(first).toStartWith("Spawned agent `first` (job `first`).");
		expect(first).toContain("proc://<id>/kill");
		expect(second).toBe("Spawned agent `second` (job `second`).");
		const description = requests[1].taskDescription;
		expect(description).toContain("Inspect the named target");
		expect(description).toContain(deliveryGuidance);
		expect(description).not.toContain("proc://");
		expect(description).not.toContain("`solutionSpace`");
	});

	it.each(["off", "on"])(
		"sends the delivery rule once through descriptors and the job lifecycle with the first spawn result (inline=%s)",
		async inline => {
			const { session, requests, mock } = await harness({}, inline);
			await session.prompt("Delegate two independent inspections");
			const sent = taskResults(requests[1].messages);
			expect(sent.map(text).filter(result => result.includes("without consuming delivery"))).toHaveLength(1);
			expect(sent.map(text)[1]).toBe("Spawned agent `second` (job `second`).");
			for (const request of requests) {
				const instructions = inline === "on" ? request.systemPrompt?.join("\n") : request.taskDescription;
				expect(instructions?.split(deliveryGuidance).length).toBe(2);
			}
			mock.push(() => ({
				content: [{ type: "toolCall", id: "third", name: "task", arguments: { name: "third", task: "Inspect" } }],
				stopReason: "toolUse",
			}));
			mock.push(() => ({ content: [{ type: "text", text: "Spawned" }], stopReason: "stop" }));
			await session.prompt("Inspect one more file");
			expect(taskResults(requests[3].messages).map(text)).toEqual([
				...sent.map(text),
				"Spawned agent `third` (job `third`).",
			]);
		},
	);
});

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { type AgentTool, isSoftToolRequirement } from "@oh-my-pi/pi-agent-core";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { REJECT_COMMAND_NAME, RESOLVE_COMMAND_NAME } from "@oh-my-pi/pi-coding-agent/tools/details/resolve";
import { queueResolveHandler, specialToolCommands } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { buildNamedToolChoice } from "@oh-my-pi/pi-coding-agent/utils/tool-choice";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession resolve reminder", () => {
	const harness = useSessionHarness();

	/** A file-backed session with one staged ast_edit preview; `toolCommands` mounts bash as a command host. */
	async function setup(toolCommands = false) {
		const bash: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type("object"),
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
		const toolRegistry = new Map([[bash.name, bash]]);
		const { session } = harness.create({
			sessionManager: SessionManager.create(harness.cwd, path.join(harness.cwd, "sessions")),
			tools: toolCommands ? [bash] : undefined,
			config: toolCommands
				? {
						toolRegistry,
						builtInToolNames: ["bash"],
						toolCommands: {
							tools: toolRegistry,
							mountedNames: new Set(),
							builtInNames: new Set(["bash"]),
							isActive: name => name === "bash",
						},
					}
				: {},
		});
		if (toolCommands) await session.setActiveToolsByName(["bash"]);
		const toolSession = {
			settings: session.settings,
			getToolChoiceQueue: () => session.toolChoiceQueue,
			buildToolChoice: (name: string) => buildNamedToolChoice(name, session.model!),
			peekQueueInvoker: () => session.peekQueueInvoker(),
			peekPendingInvoker: () => session.peekPendingInvoker(),
			clearPendingInvokers: () => session.clearPendingInvokers(),
			peekPlanProposalHandler: () => session.peekPlanProposalHandler(),
		} as unknown as ToolSession;
		let applyRuns = 0;
		queueResolveHandler(toolSession, {
			label: "AST Edit: 1 replacement in 1 file",
			sourceToolName: "ast_edit",
			apply: async () => {
				applyRuns++;
				return { content: [{ type: "text", text: "Applied" }] };
			},
		});
		return { session, toolSession, applyRuns: () => applyRuns };
	}

	function command(toolSession: ToolSession, name: string): Tool {
		const tool = specialToolCommands(toolSession).find(candidate => candidate.name === name);
		if (!tool) throw new Error(`Missing ${name} tool command`);
		return tool;
	}

	it("queues the resolve reminder as a non-forcing soft requirement falling back to reject", async () => {
		const { session } = await setup();
		expect(session.toolChoiceQueue.nextToolChoice()).toBeUndefined();

		const directive = session.nextToolChoiceDirective();
		if (!isSoftToolRequirement(directive)) throw new Error("expected soft requirement");
		// No bash tool in this session, so a non-compliant turn falls back to the recoverable `reject`.
		expect(directive.toolName).toBe(REJECT_COMMAND_NAME);
		expect(directive.satisfies?.({ name: RESOLVE_COMMAND_NAME })).toBe(true);
		expect(directive.satisfies?.({ name: "bash", arguments: { command: "resolve looks right" } })).toBe(true);
		expect(directive.satisfies?.({ name: "bash", arguments: { command: "reject wrong" } })).toBe(true);
		expect(directive.satisfies?.({ name: "bash", arguments: { command: "echo resolve" } })).toBe(false);
		expect(directive.satisfies?.({ name: "write", arguments: { path: "/tmp/out.md" } })).toBe(false);
		expect(directive.reminder[0]).toMatchObject({ role: "custom", customType: "resolve-reminder" });
		expect(session.agent.peekSteeringQueue()).toHaveLength(0);
	});

	it("escalates to bash under tool commands and explains bash calls that do not finalize", async () => {
		const { session } = await setup(true);
		const directive = session.nextToolChoiceDirective();
		if (!isSoftToolRequirement(directive)) throw new Error("expected soft requirement");
		expect(directive.toolName).toBe("bash");
		expect(directive.satisfies?.({ name: "bash", arguments: { command: "resolve looks right" } })).toBe(true);

		// Calls `bash`, the required tool, but runs `ast_edit` with `resolve` as its argument.
		const call = { name: "bash", arguments: { command: 'ast_edit resolve "looks right"' } };
		expect(directive.satisfies?.(call)).toBe(false);
		const notice = directive.unsatisfiedNotice?.(call) ?? "";
		expect(notice).toContain("runs `ast_edit`");
		expect(notice).toMatch(/`resolve "/);
		expect(notice).toMatch(/`reject "/);

		// `resolve` behind a `cd` prefix is not the leading command, so it finalizes nothing either.
		const prefixed = { name: "bash", arguments: { command: 'cd /repo && resolve "looks right"' } };
		expect(directive.satisfies?.(prefixed)).toBe(false);
		expect(directive.unsatisfiedNotice?.(prefixed)).toContain("with nothing before it");
	});

	it.each(["new", "switch", "branch"] as const)(
		"clears a staged preview after a successful %s session boundary",
		async transition => {
			const { session } = await setup();
			expect(isSoftToolRequirement(session.nextToolChoiceDirective())).toBe(true);

			if (transition === "new") {
				expect(await session.newSession()).toBe(true);
			} else if (transition === "branch") {
				session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
				const [target] = session.getUserMessagesForBranching();
				expect((await session.branch(target!.entryId)).cancelled).toBe(false);
			} else {
				const id = `target-${Snowflake.next()}`;
				const targetPath = path.join(harness.cwd, `${id}.jsonl`);
				const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: harness.cwd };
				await Bun.write(targetPath, `${JSON.stringify(header)}\n`);
				expect(await session.switchSession(targetPath)).toBe(true);
			}

			expect(session.peekPendingInvoker()).toBeUndefined();
			expect(session.nextToolChoiceDirective()).toBeUndefined();
		},
	);

	it("dispatches a staged preview through the production toolSession wiring and drains the gate", async () => {
		const { session, toolSession, applyRuns } = await setup();
		await command(toolSession, RESOLVE_COMMAND_NAME).execute("resolve-call", { reason: "looks correct" });
		expect(applyRuns()).toBe(1);
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});

	it("drains a phantom pending gate when reject cannot dispatch", async () => {
		const { session, toolSession } = await setup();
		const facade = {
			...toolSession,
			peekQueueInvoker: () => undefined,
			peekPendingInvoker: () => undefined,
			peekPlanProposalHandler: () => undefined,
		} as ToolSession;

		const result = await command(facade, REJECT_COMMAND_NAME).execute("reject-call", { reason: "drain stale gate" });
		expect(result.isError ?? false).toBe(false);
		expect(session.nextToolChoiceDirective()).toBeUndefined();
	});
});

/**
 * `/plan-orchestrate`: an orchestrated plan drafts a subagent fan-out, and the approved plan executes under the
 * orchestrate contract. The contract rides on the plan reference (re-sent after compaction or resume) and only
 * applies while the `task` tool it dispatches through is enabled.
 */
import { describe, expect, it } from "bun:test";
import { renderOrchestrateNotice } from "../src/modes/magic-keywords";
import { convertToLlm, PLAN_MODE_CONTEXT_MESSAGE_TYPE } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";
import { messageTexts, stubTool, type TestSession, useSessionHarness, writeLocalUrl } from "./helpers/agent-session-8";

/** The tool-independent opening sentence of the orchestrate contract. */
const CONTRACT = renderOrchestrateNotice({ tools: ["task"] }).split("\n")[1]!;
const PLAN_URL = "local://build-plan.md";
const PLAN = "# Build\n\nPLAN-MARKER\n";

describe("AgentSession /plan-orchestrate", () => {
	const harness = useSessionHarness();

	function createSession(options: { task: boolean; sessionManager?: SessionManager }): TestSession {
		return harness.create({
			tools: [stubTool("read"), ...(options.task ? [stubTool("task")] : [])],
			...(options.sessionManager ? { sessionManager: options.sessionManager } : {}),
			agent: { convertToLlm },
			mock: { handler: { content: ["ok"] } },
		});
	}

	/** Prompts once and returns the texts of the first LLM request. */
	async function promptOnce({ session, mock }: TestSession, text: string): Promise<string[]> {
		await session.prompt(text);
		await session.waitForIdle();
		return messageTexts(mock.calls[0]!.context.messages);
	}

	it.each([
		{ name: "orchestrated plan with task", orchestrate: true, task: true, expected: true },
		{ name: "orchestrated plan without task", orchestrate: true, task: false, expected: false },
		{ name: "plain plan with task", orchestrate: false, task: true, expected: false },
	])("plan-mode prompt asks for an Orchestration section: $name", async ({ orchestrate, task, expected }) => {
		const created = createSession({ task });
		created.session.setPlanModeState({
			enabled: true,
			planFilePath: PLAN_URL,
			...(orchestrate ? { orchestrate: true } : {}),
		});

		const texts = await promptOnce(created, "plan the build");

		// Control: the plan-mode message was injected, so an absent block is the gate's doing, not a missing message.
		expect(
			created.session.agent.state.messages.some(
				message => message.role === "custom" && message.customType === PLAN_MODE_CONTEXT_MESSAGE_TYPE,
			),
		).toBe(true);
		expect(texts.some(text => text.includes("## Orchestrated execution"))).toBe(expected);
	});

	it.each([
		{ name: "orchestrated plan with task", orchestrate: true, task: true, contract: true },
		{ name: "orchestrated plan without task", orchestrate: true, task: false, contract: false },
		{ name: "plain plan with task", orchestrate: false, task: true, contract: false },
	])("approved plan reference carries the contract: $name", async ({ orchestrate, task, contract }) => {
		const created = createSession({ task });
		writeLocalUrl(created.sessionManager, PLAN_URL, PLAN);
		created.session.setPlanReferencePath(PLAN_URL, { orchestrate });

		const texts = await promptOnce(created, "continue");

		expect(texts.some(text => text.includes("PLAN-MARKER"))).toBe(true);
		expect(texts.some(text => text.includes(CONTRACT))).toBe(contract);
	});

	it.each([
		{ name: "orchestrated approval", orchestrate: true },
		{ name: "plain approval", orchestrate: false },
	])("resumed session restores the contract from the approval journal: $name", async ({ orchestrate }) => {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		sessionManager.appendModeChange("none", {
			approvedPlanFilePath: PLAN_URL,
			...(orchestrate ? { approvedPlanOrchestrate: true } : {}),
		});
		writeLocalUrl(sessionManager, PLAN_URL, PLAN);
		const created = createSession({ task: true, sessionManager });

		const texts = await promptOnce(created, "continue");

		expect(texts.some(text => text.includes("PLAN-MARKER"))).toBe(true);
		expect(texts.some(text => text.includes(CONTRACT))).toBe(orchestrate);
	});
});

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	RPC_PLAN_APPROVE_OPTION,
	RPC_PLAN_REFINE_OPTION,
	RpcPlanController,
	type RpcPlanApprovalRequest,
	type RpcPlanSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { PlanProposalHandler } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

/** One approval the controller asked the host to show, answered by the test. */
interface PendingApproval {
	request: RpcPlanApprovalRequest;
	signal: AbortSignal;
	answer: (choice: string | undefined) => void;
}

describe("RPC plan mode", () => {
	let directory: string | undefined;

	afterEach(async () => {
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	/** A session double with a real plan file on disk and a journal the test can read. */
	async function setup() {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-plan-"));
		const artifactsDir = path.join(directory, "artifacts");
		const journal: Array<{ mode: string; data?: Record<string, unknown> }> = [];
		let planState: PlanModeState | undefined;
		let handler: PlanProposalHandler | undefined;
		let referencePath: string | undefined;
		let awaitsUser = false;
		const session: RpcPlanSession = {
			settings: Settings.isolated(),
			sessionManager: {
				getArtifactsDir: () => artifactsDir,
				getSessionId: () => "plan-session",
				getCwd: () => directory!,
				appendModeChange: (mode: string, data?: Record<string, unknown>) => {
					journal.push({ mode, data });
					return "entry";
				},
			} as unknown as RpcPlanSession["sessionManager"],
			getPlanModeState: () => planState,
			setPlanModeState: state => {
				planState = state;
			},
			setPlanProposalHandler: next => {
				handler = next ?? undefined;
			},
			setPlanReferencePath: next => {
				referencePath = next;
			},
			awaitUserBeforePlanDecision: () => {
				awaitsUser = true;
			},
			setSessionSwitchReconciler: () => {},
		};

		// The plan the agent proposes: more lines than the approval previews.
		const planPath = path.join(artifactsDir, "local", "login-plan.md");
		await fs.mkdir(path.dirname(planPath), { recursive: true });
		await fs.writeFile(planPath, Array.from({ length: 20 }, (_, index) => `step ${index + 1}`).join("\n"));

		// Each approval the controller asks for settles the waiter of the `propose` call that caused it.
		let requested: ((approval: PendingApproval) => void) | undefined;
		const controller = new RpcPlanController(session, (request, signal) => {
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			requested?.({ request, signal, answer: resolve });
			return promise;
		});

		/** Calls `propose` the way the tool does and waits until its approval is pending. */
		async function propose(signal?: AbortSignal) {
			if (!handler) throw new Error("no proposal handler installed");
			const shown = Promise.withResolvers<PendingApproval>();
			requested = shown.resolve;
			const result = handler("login", signal);
			return { result, approval: await shown.promise };
		}

		return {
			controller,
			journal,
			planPath,
			propose,
			planning: () => planState?.enabled === true,
			reference: () => referencePath,
			awaitsUser: () => awaitsUser,
		};
	}

	const text = (result: AgentToolResult<unknown>) =>
		result.content.map(part => (part.type === "text" ? part.text : "")).join("");

	test("on and off are idempotent and journaled once each", async () => {
		const { controller, journal, planning } = await setup();
		controller.setEnabled(true);
		controller.setEnabled(true);
		expect(planning()).toBe(true);
		controller.setEnabled(false);
		controller.setEnabled(false);
		expect(planning()).toBe(false);
		expect(journal.map(entry => entry.mode)).toEqual(["plan", "none"]);
	});

	test("approval shows a preview and the plan file, and approve exits with the plan as reference", async () => {
		const { controller, journal, planPath, propose, planning, reference } = await setup();
		controller.setEnabled(true);
		const { result, approval } = await propose();

		expect(approval.request.planFilePath).toBe(planPath);
		expect(approval.request.options).toEqual([RPC_PLAN_APPROVE_OPTION, RPC_PLAN_REFINE_OPTION]);
		expect(approval.request.title).toContain("step 12\n…");
		expect(approval.request.title).not.toContain("step 13");

		approval.answer(RPC_PLAN_APPROVE_OPTION);
		expect(text(await result)).toContain("Plan approved");
		expect(planning()).toBe(false);
		expect(reference()).toBe("local://login-plan.md");
		expect(journal.at(-1)).toEqual({ mode: "none", data: { approvedPlanFilePath: "local://login-plan.md" } });
	});

	test.each([
		["Refine", RPC_PLAN_REFINE_OPTION],
		["a dismissal", undefined],
	])("%s keeps planning and makes the agent wait for the user's feedback", async (_case, choice) => {
		const { controller, propose, planning, reference, awaitsUser } = await setup();
		controller.setEnabled(true);
		const { result, approval } = await propose();
		approval.answer(choice);
		expect(text(await result)).toContain("wait for their feedback");
		expect(planning()).toBe(true);
		expect(awaitsUser()).toBe(true);
		expect(reference()).toBeUndefined();
	});

	test("Stop closes the open approval and does not approve", async () => {
		const { controller, propose, planning, reference } = await setup();
		controller.setEnabled(true);
		const stop = new AbortController();
		const { result, approval } = await propose(stop.signal);
		stop.abort();
		expect(approval.signal.aborted).toBe(true);
		approval.answer(undefined);
		await result;
		expect(planning()).toBe(true);
		expect(reference()).toBeUndefined();
	});

	test("a late approve after leaving and re-entering plan mode does not touch the new plan mode", async () => {
		const { controller, propose, planning, reference, awaitsUser } = await setup();
		controller.setEnabled(true);
		const { result, approval } = await propose();
		controller.setEnabled(false);
		expect(approval.signal.aborted).toBe(true);
		controller.setEnabled(true);

		approval.answer(RPC_PLAN_APPROVE_OPTION);
		expect(text(await result)).not.toContain("Plan approved");
		expect(planning()).toBe(true);
		expect(reference()).toBeUndefined();
		expect(awaitsUser()).toBe(false);
	});
});

import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	RPC_PLAN_APPROVE_OPTION,
	RPC_PLAN_REFINE_OPTION,
	RpcPlanController,
	type RpcPlanApprovalRequest,
	type RpcPlanSession,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-plan";
import * as planFiles from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import { resolvePlanFilePath } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { PlanProposalHandler } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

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

	/** A session double over a real in-memory session manager, with a real plan file on disk. */
	async function setup(
		options: {
			extensionWrite?: boolean;
			journaledPlan?: boolean;
			failRestore?: boolean;
			streaming?: boolean;
			holdActivation?: boolean;
			holdContext?: boolean;
			holdRestore?: boolean;
			writeDisabled?: boolean;
		} = {},
	) {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-plan-"));
		const sessionManager = SessionManager.inMemory(directory);
		if (options.journaledPlan) sessionManager.appendModeChange("plan", { planFilePath: "local://PLAN.md" });
		let planState: PlanModeState | undefined;
		let handler: PlanProposalHandler | undefined;
		let referencePath: string | undefined;
		let referenceSent = false;
		let awaitsUser = false;
		let tools = options.writeDisabled ? ["read", "bash"] : ["read", "write", "bash"];
		let failRestore = options.failRestore === true;
		// Held steps stay pending until the test releases them.
		const activation = Promise.withResolvers<void>();
		if (!options.holdActivation) activation.resolve();
		const context = Promise.withResolvers<void>();
		if (!options.holdContext) context.resolve();
		const contextSent = Promise.withResolvers<void>();
		const restore = Promise.withResolvers<void>();
		if (!options.holdRestore) restore.resolve();
		// Tool changes run one at a time, as the session's tool registry queue runs them.
		let toolQueue = Promise.resolve();
		const mutateTools = (change: () => Promise<void>) => {
			const run = toolQueue.then(change);
			toolQueue = run.catch(() => {});
			return run;
		};
		const session: RpcPlanSession = {
			settings: Settings.isolated(),
			sessionManager,
			isStreaming: options.streaming === true,
			isCompacting: false,
			subscribe: () => () => {},
			getEnabledToolNames: () => tools,
			getMountedToolCommandNames: () => [],
			getAllToolNames: () => tools,
			hasBuiltInTool: () => !options.extensionWrite,
			setActiveToolsByName: next =>
				mutateTools(async () => {
					await activation.promise;
					tools = next;
				}),
			restoreNonMCPToolPresentation: enabled =>
				mutateTools(async () => {
					await restore.promise;
					if (failRestore) {
						failRestore = false;
						throw new Error("system prompt rebuild failed");
					}
					tools = enabled;
				}),
			proposeHeadRefresh: async () => {},
			sendPlanModeContext: () => {
				contextSent.resolve();
				return context.promise;
			},
			markPlanReferenceSent: () => {
				referenceSent = true;
			},
			resetPlanReferenceSent: () => {
				referenceSent = false;
			},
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
		};

		// The plan the agent proposes: more lines than the approval previews.
		const planPath = resolvePlanFilePath("local://login-plan.md", {
			localProtocolOptions: {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionManager.getSessionId(),
			},
			cwd: directory,
		});
		await fs.mkdir(path.dirname(planPath), { recursive: true });
		await fs.writeFile(planPath, Array.from({ length: 20 }, (_, index) => `step ${index + 1}`).join("\n"));

		// Each approval the controller asks for settles the waiter of the `propose` call that caused it.
		let requested: ((approval: PendingApproval) => void) | undefined;
		let approvalsShown = 0;
		const controller = new RpcPlanController(session, (request, signal) => {
			approvalsShown++;
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			requested?.({ request, signal, answer: resolve });
			return promise;
		});

		/** Settles once the next approval is pending. */
		function nextApproval(): Promise<PendingApproval> {
			const shown = Promise.withResolvers<PendingApproval>();
			requested = shown.resolve;
			return shown.promise;
		}

		/** Calls `propose` the way the tool does; `shown` settles once its approval is pending. */
		function startProposal(signal?: AbortSignal) {
			if (!handler) throw new Error("no proposal handler installed");
			const shown = nextApproval();
			return { result: handler("login", signal), shown };
		}

		/** Calls `propose` and waits until its approval is pending. */
		async function propose(signal?: AbortSignal) {
			const { result, shown } = startProposal(signal);
			return { result, approval: await shown };
		}

		return {
			controller,
			session,
			journal: () => sessionManager.getBranch().flatMap(entry => (entry.type === "mode_change" ? [entry.mode] : [])),
			lastJournal: () => sessionManager.getBranch().findLast(entry => entry.type === "mode_change"),
			planPath,
			propose,
			startProposal,
			nextApproval,
			tools: () => tools,
			planning: () => planState?.enabled === true,
			reference: () => referencePath,
			referenceSent: () => referenceSent,
			awaitsUser: () => awaitsUser,
			approvalsShown: () => approvalsShown,
			handler: () => handler,
			releaseActivation: () => activation.resolve(),
			releaseContext: () => context.resolve(),
			releaseRestore: () => restore.resolve(),
			contextSent: contextSent.promise,
			/** Switches to a fresh transcript the way `new_session` does, before the session runs its reconciler. */
			switchTranscript: () => sessionManager.newSession(),
			/** Runs the controller's session switch reconcile, as the RPC host's reconciler does once the switch settles. */
			reconcileSwitch: () => controller.reconcileSessionSwitch(),
		};
	}

	const text = (result: AgentToolResult<unknown>) =>
		result.content.map(part => (part.type === "text" ? part.text : "")).join("");

	test("on and off are idempotent, journaled once each, and swap the tool set", async () => {
		const { controller, journal, planning, tools } = await setup({ extensionWrite: true });
		await controller.setEnabled(true);
		await controller.setEnabled(true);
		expect(planning()).toBe(true);
		// An extension `write` bypasses the plan-file guard, so planning runs without it.
		expect(tools()).toEqual(["read", "bash"]);
		await controller.setEnabled(false);
		await controller.setEnabled(false);
		expect(planning()).toBe(false);
		expect(tools()).toEqual(["read", "write", "bash"]);
		expect(journal()).toEqual(["plan", "none"]);
	});

	test("a transcript reopened in plan mode starts outside it", async () => {
		const { journal, planning } = await setup({ journaledPlan: true });
		expect(planning()).toBe(false);
		expect(journal()).toEqual(["plan", "none"]);
	});

	test("approve hands the agent the plan as it is on disk when approved", async () => {
		const { controller, lastJournal, planPath, propose, planning, reference, referenceSent } = await setup();
		await controller.setEnabled(true);
		const { result, approval } = await propose();

		expect(approval.request.planFilePath).toBe(planPath);
		expect(approval.request.options).toEqual([RPC_PLAN_APPROVE_OPTION, RPC_PLAN_REFINE_OPTION]);
		expect(approval.request.title).toContain("step 12\n…");
		expect(approval.request.title).not.toContain("step 13");

		// The user edits the plan while the approval is open.
		await fs.writeFile(planPath, "edited step");
		approval.answer(RPC_PLAN_APPROVE_OPTION);
		const approved = text(await result);
		expect(approved).toContain("edited step");
		expect(approved).not.toContain("step 20");
		expect(planning()).toBe(false);
		expect(reference()).toBe("local://login-plan.md");
		expect(referenceSent()).toBe(true);
		expect(lastJournal()).toMatchObject({ mode: "none", data: { approvedPlanFilePath: "local://login-plan.md" } });
	});

	test.each([
		["Refine", RPC_PLAN_REFINE_OPTION],
		["a dismissal", undefined],
	])("%s keeps planning and makes the agent wait for the user's feedback", async (_case, choice) => {
		const { controller, propose, planning, reference, awaitsUser } = await setup();
		await controller.setEnabled(true);
		const { result, approval } = await propose();
		approval.answer(choice);
		expect(text(await result)).toContain("wait for their feedback");
		expect(planning()).toBe(true);
		expect(awaitsUser()).toBe(true);
		expect(reference()).toBeUndefined();
	});

	test("a review hands over the plan as approved, whatever happens to the file afterwards", async () => {
		const { controller, session, planPath, releaseRestore, nextApproval } = await setup({
			holdRestore: true,
		});
		await controller.setEnabled(true);
		const execute = vi.fn(async (_approvedPrompt: string) => {});
		const review = await controller.prepareReview(execute);
		const leaving = Promise.withResolvers<void>();
		session.setPlanProposalHandler = () => leaving.resolve();
		const shown = nextApproval();
		const reviewed = review();
		(await shown).answer(RPC_PLAN_APPROVE_OPTION);
		await leaving.promise;
		await fs.writeFile(planPath, "changed after the approval");
		releaseRestore();
		await reviewed;

		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute.mock.calls[0]![0]).toContain("step 20");
		expect(execute.mock.calls[0]![0]).not.toContain("changed after the approval");
	});

	test("a prompt sent while an approved plan mode ends does not get its own copy of the plan", async () => {
		const { controller, session, nextApproval, planning, referenceSent } = await setup();
		await controller.setEnabled(true);
		// The session adds the plan to a prompt once plan mode is off, unless it counts as delivered.
		const due: boolean[] = [];
		session.proposeHeadRefresh = async () => {
			due.push(!planning() && !referenceSent());
		};
		const review = await controller.prepareReview(async () => {});
		const shown = nextApproval();
		const reviewed = review();
		(await shown).answer(RPC_PLAN_APPROVE_OPTION);
		await reviewed;
		expect(planning()).toBe(false);
		expect(due).toEqual([false]);
	});

	test("a review approved right before a session switch starts no work in the new transcript", async () => {
		const { controller, session, releaseRestore, switchTranscript, nextApproval, planning, referenceSent } =
			await setup({
				holdRestore: true,
			});
		await controller.setEnabled(true);
		const execute = vi.fn(async (_approvedPrompt: string) => {});
		const review = await controller.prepareReview(execute);
		const leaving = Promise.withResolvers<void>();
		session.setPlanProposalHandler = () => leaving.resolve();
		const shown = nextApproval();
		const reviewed = review();
		(await shown).answer(RPC_PLAN_APPROVE_OPTION);
		// The transcript changes while leaving plan mode still restores the tools.
		await leaving.promise;
		await switchTranscript();
		releaseRestore();
		await expect(reviewed).rejects.toThrow("stopped before its work started");
		// Nothing carried the plan, so it stays due.
		expect(referenceSent()).toBe(false);
		expect(execute).not.toHaveBeenCalled();
		expect(planning()).toBe(false);
	});

	test("Stop closes the open approval and does not approve", async () => {
		const { controller, propose, planning, reference } = await setup();
		await controller.setEnabled(true);
		const stop = new AbortController();
		const { result, approval } = await propose(stop.signal);
		stop.abort();
		expect(approval.signal.aborted).toBe(true);
		approval.answer(undefined);
		await result;
		expect(planning()).toBe(true);
		expect(reference()).toBeUndefined();
	});

	test("leaving plan mode while the plan is being read shows no approval", async () => {
		const { controller, startProposal, approvalsShown, planning } = await setup();
		await controller.setEnabled(true);
		const { result } = startProposal();
		await controller.setEnabled(false);
		expect(text(await result)).toContain("plan mode is off");
		expect(approvalsShown()).toBe(0);
		expect(planning()).toBe(false);
	});

	test("a late approve after leaving and re-entering plan mode does not touch the new plan mode", async () => {
		const { controller, propose, planning, reference, awaitsUser } = await setup();
		await controller.setEnabled(true);
		const { result, approval } = await propose();
		await controller.setEnabled(false);
		expect(approval.signal.aborted).toBe(true);
		await controller.setEnabled(true);

		approval.answer(RPC_PLAN_APPROVE_OPTION);
		expect(text(await result)).not.toContain("Plan approved");
		expect(planning()).toBe(true);
		expect(reference()).toBeUndefined();
		expect(awaitsUser()).toBe(false);
	});

	test("leaving and re-entering plan mode while the approved plan is reread does not approve or leave the new plan mode", async () => {
		const { controller, propose, planning, reference, journal } = await setup();
		await controller.setEnabled(true);
		const { result, approval } = await propose();

		// Hold the reread that follows the approval until plan mode was left and entered again.
		const reread = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const read = planFiles.readPlanFile;
		const spy = spyOn(planFiles, "readPlanFile").mockImplementation(async (...args) => {
			reread.resolve();
			await release.promise;
			return read(...args);
		});
		try {
			approval.answer(RPC_PLAN_APPROVE_OPTION);
			await reread.promise;
			await controller.setEnabled(false);
			await controller.setEnabled(true);
			release.resolve();
			expect(text(await result)).not.toContain("Plan approved");
		} finally {
			spy.mockRestore();
		}
		expect(planning()).toBe(true);
		expect(reference()).toBeUndefined();
		expect(journal()).toEqual(["plan", "none", "plan"]);
	});

	test("a failed tool restore keeps plan mode and its saved tools, so leaving can be retried", async () => {
		const { controller, planning, tools, handler } = await setup({ extensionWrite: true, failRestore: true });
		await controller.setEnabled(true);
		expect(tools()).toEqual(["read", "bash"]);

		await expect(controller.setEnabled(false)).rejects.toThrow("system prompt rebuild failed");
		expect(planning()).toBe(true);
		expect(handler()).toBeDefined();

		await controller.setEnabled(false);
		expect(planning()).toBe(false);
		expect(tools()).toEqual(["read", "write", "bash"]);
	});

	test("a session switch whose tool restore fails keeps plan mode's write guard, journaled in the new transcript", async () => {
		const { controller, planning, tools, handler, journal, switchTranscript, reconcileSwitch } = await setup({
			writeDisabled: true,
			failRestore: true,
		});
		await controller.setEnabled(true);
		expect(tools()).toEqual(["read", "bash", "write"]);
		await switchTranscript();
		await expect(reconcileSwitch()).rejects.toThrow("system prompt rebuild failed");

		// The plan tools are still on, `write` included, so plan mode stays on to guard it and the new journal says so.
		expect(tools()).toEqual(["read", "bash", "write"]);
		expect(planning()).toBe(true);
		expect(handler()).toBeDefined();
		expect(journal()).toEqual(["plan"]);

		// Leaving retries the restore and takes the plan-granted `write` away again.
		await controller.setEnabled(false);
		expect(planning()).toBe(false);
		expect(tools()).toEqual(["read", "bash"]);
		expect(journal()).toEqual(["plan", "none"]);
	});

	test("keeps a plan-granted write guarded until leaving has actually taken it away", async () => {
		const { controller, planning, tools, handler, releaseRestore } = await setup({
			writeDisabled: true,
			holdRestore: true,
		});
		await controller.setEnabled(true);
		const leaving = controller.setEnabled(false);

		// The restore is still pending: `write` is live, so plan mode keeps guarding it, but no plan can be approved.
		expect(tools()).toEqual(["read", "bash", "write"]);
		expect(planning()).toBe(true);
		expect(handler()).toBeUndefined();

		releaseRestore();
		await leaving;
		expect(tools()).toEqual(["read", "bash"]);
		expect(planning()).toBe(false);
	});

	test("an approval open when leaving starts answers that plan mode ended, even while the tools still restore", async () => {
		const { controller, propose, journal, releaseRestore } = await setup({ holdRestore: true });
		await controller.setEnabled(true);
		const { result, approval } = await propose();
		const leaving = controller.setEnabled(false);
		// The host closes the aborted dialog without an answer.
		expect(approval.signal.aborted).toBe(true);
		approval.answer(undefined);
		const text = (await result).content.map(block => (block.type === "text" ? block.text : "")).join("");
		releaseRestore();
		await leaving;

		expect(text).toContain("plan mode is off");
		expect(journal()).toEqual(["plan", "none"]);
	});

	test("leaves plan mode it did not enter, such as --plan-yolo's, to its owner across a session switch", async () => {
		const { controller, session, planning, tools, handler, journal, switchTranscript, reconcileSwitch } =
			await setup();
		const owner: PlanProposalHandler = async () => ({ content: [] });
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md", workflow: "parallel" });
		session.setPlanProposalHandler(owner);

		await switchTranscript();
		await reconcileSwitch();
		await controller.setEnabled(false);
		expect(planning()).toBe(true);
		expect(handler()).toBe(owner);
		expect(tools()).toEqual(["read", "write", "bash"]);
		expect(journal()).toEqual([]);
	});

	test("a session switch during the plan tool switch restores the tools and journals nothing in the new transcript", async () => {
		const { controller, planning, tools, handler, journal, releaseActivation, switchTranscript, reconcileSwitch } =
			await setup({ extensionWrite: true, holdActivation: true });
		const entering = controller.setEnabled(true);
		await switchTranscript();
		const reconciled = reconcileSwitch();
		releaseActivation();
		await Promise.all([entering, reconciled]);

		expect(planning()).toBe(false);
		expect(handler()).toBeUndefined();
		expect(tools()).toEqual(["read", "write", "bash"]);
		expect(journal()).toEqual([]);
	});

	test("a session switch while plan mode context is steered in journals nothing in the new transcript", async () => {
		const {
			controller,
			planning,
			tools,
			handler,
			journal,
			releaseContext,
			contextSent,
			switchTranscript,
			reconcileSwitch,
		} = await setup({ extensionWrite: true, streaming: true, holdContext: true });
		const entering = controller.setEnabled(true);
		await contextSent;
		await switchTranscript();
		await reconcileSwitch();
		releaseContext();
		await entering;

		expect(planning()).toBe(false);
		expect(handler()).toBeUndefined();
		expect(tools()).toEqual(["read", "write", "bash"]);
		expect(journal()).toEqual([]);
	});

	test("re-entering plan mode while leaving it still restores tools keeps the tools from before planning", async () => {
		const { controller, planning, tools, releaseRestore } = await setup({ extensionWrite: true, holdRestore: true });
		await controller.setEnabled(true);
		const leaving = controller.setEnabled(false);
		const entering = controller.setEnabled(true);
		releaseRestore();
		await Promise.all([leaving, entering]);
		expect(planning()).toBe(true);
		expect(tools()).toEqual(["read", "bash"]);

		await controller.setEnabled(false);
		expect(planning()).toBe(false);
		expect(tools()).toEqual(["read", "write", "bash"]);
	});

	test("a session switch while leaving still restores tools keeps that exit and a pending re-entry out of the new transcript", async () => {
		const { controller, planning, tools, handler, journal, releaseRestore, switchTranscript, reconcileSwitch } =
			await setup({ extensionWrite: true, holdRestore: true });
		await controller.setEnabled(true);
		const leaving = controller.setEnabled(false);
		const entering = controller.setEnabled(true);
		await switchTranscript();
		const reconciled = reconcileSwitch();
		releaseRestore();
		await Promise.all([leaving, entering, reconciled]);

		expect(planning()).toBe(false);
		expect(handler()).toBeUndefined();
		expect(tools()).toEqual(["read", "write", "bash"]);
		expect(journal()).toEqual([]);
	});

	test.each([
		{ step: "plan tool switch", options: { holdActivation: true } },
		{ step: "plan mode steer", options: { streaming: true, holdContext: true } },
	])(
		"a $step that settles after the transcript switched but before its reconciler journals nothing in the new transcript",
		async ({ options }) => {
			const {
				controller,
				planning,
				tools,
				handler,
				journal,
				releaseActivation,
				releaseContext,
				contextSent,
				switchTranscript,
				reconcileSwitch,
			} = await setup({ extensionWrite: true, ...options });
			const entering = controller.setEnabled(true);
			if (options.holdContext) await contextSent;
			await switchTranscript();
			releaseActivation();
			releaseContext();
			await entering;
			expect(journal()).toEqual([]);

			await reconcileSwitch();
			expect(planning()).toBe(false);
			expect(handler()).toBeUndefined();
			expect(tools()).toEqual(["read", "write", "bash"]);
			expect(journal()).toEqual([]);
		},
	);
});

describe("RPC plan mode on a real session without bash", () => {
	afterEach(disposeTestSessions);

	/** A registered tool that only needs a name to be presented. */
	function fakeTool(name: string): AgentTool {
		return {
			name,
			label: name,
			description: `Fake ${name}`,
			parameters: type({}),
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
	}

	test("presents `propose` while planning and drops it on /plan off", async () => {
		// No tool-command transport, so `propose` is presented top-level only while plan mode is on.
		const toolRegistry = new Map(["read", "write", "propose"].map(name => [name, fakeTool(name)]));
		const { session } = createTestSession({
			tools: [toolRegistry.get("read")!],
			config: { toolRegistry, builtInToolNames: ["read", "write"] },
		});
		const controller = new RpcPlanController(session, async () => undefined);

		await controller.setEnabled(true);
		expect(session.getActiveToolNames()).toContain("propose");

		await controller.setEnabled(false);
		expect(session.getPlanModeState()).toBeUndefined();
		expect(session.getActiveToolNames()).toEqual(["read"]);
	});
});

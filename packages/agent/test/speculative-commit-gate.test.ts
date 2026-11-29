import { describe, expect, it } from "bun:test";
import type { SpeculativeOperationCoordinator } from "@oh-my-pi/pi-agent-core/speculative-execution";
import type { AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { type pathSchema, speculativeCoordinator, speculativeReadTool } from "./helpers/uagent1";

const textOf = (result: { content: ToolResultMessage["content"] } | undefined) =>
	result?.content.find(entry => entry.type === "text")?.text;

/**
 * A versioned file: the speculative read snapshots `content#v<version>` at execution
 * time, and host validation vetoes the snapshot once the live version moved on.
 */
function setup() {
	const file = { content: "parent-content", version: 1 };
	const speculativeExecutions: string[] = [];
	const ordinaryExecutions: string[] = [];
	const tool = speculativeReadTool(
		"read",
		path => {
			speculativeExecutions.push(path);
			return `${file.content}#v${file.version}`;
		},
		path => {
			ordinaryExecutions.push(path);
			return `${file.content}#v${file.version}`;
		},
	);
	const { coordinator } = speculativeCoordinator(tool, {
		host: {
			authorize: () => ({ allowed: true }),
			validate: ({ physicalOutcome }) => {
				const digest = textOf(physicalOutcome.result)?.match(/#v(\d+)$/)?.[1];
				return digest === undefined || Number(digest) === file.version;
			},
		},
	});
	return { tool, coordinator, file, speculativeExecutions, ordinaryExecutions };
}

/** Admits an eval-shadow read of `path` depending on `dependencies`. */
const admitRead = (
	coordinator: SpeculativeOperationCoordinator,
	tool: AgentTool<typeof pathSchema>,
	id: string,
	path: string,
	dependencies: string[] = [],
) =>
	coordinator.admit({
		candidateId: id,
		parentToolCallId: "eval-1",
		dependencies,
		toolCall: { type: "toolCall", id: `${id}-call`, name: "read", arguments: { path } },
		tool,
		source: "eval_shadow",
	});

/** Admits and runs the parent read, then admits a child whose path derives from its result. */
async function parentAndDerivedChild(coordinator: SpeculativeOperationCoordinator, tool: AgentTool<typeof pathSchema>) {
	const parent = await admitRead(coordinator, tool, "parent", "/tmp/parent.txt");
	await coordinator.finalizeAdmissions();
	const parentOutcome = await parent?.outcome;
	expect(parentOutcome?.kind).toBe("result");
	const parentText = parentOutcome?.kind === "result" ? textOf(parentOutcome.result) : "";
	const childArgs = { path: `/tmp/derived-${parentText}.txt` };
	const child = await admitRead(coordinator, tool, "child", childArgs.path, ["parent"]);
	return { parent, child, childArgs };
}

describe("speculative commit gate", () => {
	it("discards result-dependent children without executing when the parent commit is vetoed", async () => {
		const { tool, coordinator, file, speculativeExecutions, ordinaryExecutions } = setup();
		const { parent, child, childArgs } = await parentAndDerivedChild(coordinator, tool);

		// The file changes after speculative execution but before commit, so host
		// validation vetoes the parent's stale snapshot.
		file.content = "rewritten-content";
		file.version = 2;

		await expect(parent?.commit({ path: "/tmp/parent.txt" })).resolves.toBeUndefined();
		await expect(child?.outcome).rejects.toThrow(/dependency parent/);
		await expect(child?.commit(childArgs)).resolves.toBeUndefined();
		// The dependent never touched the derived path: it is discarded instead of consuming the stale result.
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt"]);

		const fallback = await tool.execute("parent-call", { path: "/tmp/parent.txt" });
		expect(ordinaryExecutions).toEqual(["/tmp/parent.txt"]);
		expect(textOf(fallback)).toBe("rewritten-content#v2");
		await coordinator.close("test complete");
	});

	it("runs and claims dependents once their dependencies commit", async () => {
		const { tool, coordinator, speculativeExecutions } = setup();
		const { parent, child, childArgs } = await parentAndDerivedChild(coordinator, tool);

		// Stable file: the parent commits, which releases the queued dependent.
		expect(textOf(await parent?.commit({ path: "/tmp/parent.txt" }))).toBe("parent-content#v1");
		expect((await child?.outcome)?.kind).toBe("result");
		expect(textOf(await child?.commit(childArgs))).toBe("parent-content#v1");
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt", childArgs.path]);

		// Already-committed fast path: a dependent admitted after its dependency committed
		// starts without waiting for another release.
		const grandchild = await admitRead(coordinator, tool, "grandchild", "/tmp/grandchild.txt", ["child"]);
		expect((await grandchild?.outcome)?.kind).toBe("result");
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt", childArgs.path, "/tmp/grandchild.txt"]);
		await coordinator.close("test complete");
	});

	it("unblocks a claimed direct candidate when host captureEvidence declines before execution", async () => {
		const { tool, speculativeExecutions } = setup();
		const captureStarted = Promise.withResolvers<void>();
		const releaseCapture = Promise.withResolvers<void>();
		const discarded: Array<{ id: string; reason: string }> = [];
		const telemetry: Array<{ candidateId: string; outcome: string; reason?: string }> = [];
		let policyDiscards = 0;
		const wrappedTool: AgentTool<typeof pathSchema> = {
			...tool,
			speculation: {
				finalized: {
					...tool.speculation!.finalized!,
					discard() {
						policyDiscards++;
					},
				},
			},
		};
		const { context, loopConfig, coordinator } = speculativeCoordinator(
			wrappedTool,
			{
				onTelemetry: ({ candidateId, outcome, reason }) => void telemetry.push({ candidateId, outcome, reason }),
				host: {
					authorize: () => ({ allowed: true, deferBeforeToolCall: true }),
					async captureEvidence() {
						captureStarted.resolve();
						await releaseCapture.promise;
						return false;
					},
					discard: ({ candidateId, reason }) => void discarded.push({ id: candidateId, reason }),
				},
			},
			{ beforeToolCall: async () => undefined },
		);
		const toolCall = {
			type: "toolCall" as const,
			id: "claimed-declined",
			name: "read",
			arguments: { path: "/tmp/image.png" },
		};
		coordinator.admitFinalized(context, toolCall, loopConfig, undefined);
		await coordinator.settleAdmissions();
		await coordinator.reconcileFinalCalls(new Map([[toolCall.id, { ...toolCall }]]));
		await coordinator.finalizeAdmissions();
		await captureStarted.promise;

		// Claim arrives while captureEvidence is still suspended in-flight.
		const claimPromise = coordinator.claim(wrappedTool, toolCall, { path: "/tmp/image.png" });
		await Bun.sleep(5);
		releaseCapture.resolve();

		await expect(claimPromise).resolves.toBeUndefined();
		const reason = "host declined speculative evidence capture";
		expect(speculativeExecutions).toEqual([]);
		expect(policyDiscards).toBe(1);
		expect(discarded).toEqual([{ id: "claimed-declined", reason }]);
		expect(telemetry).toContainEqual({ candidateId: "claimed-declined", outcome: "discarded", reason });
		await coordinator.close("test complete");
	});

	it("unblocks a committed dependent child when its in-flight parent fails", async () => {
		const parentStarted = Promise.withResolvers<void>();
		const releaseParent = Promise.withResolvers<void>();
		const speculativeExecutions: string[] = [];
		const tool = speculativeReadTool(
			"read",
			async path => {
				speculativeExecutions.push(path);
				if (path !== "/tmp/parent.txt") return "ok";
				parentStarted.resolve();
				await releaseParent.promise;
				throw new Error("parent failed");
			},
			() => "",
		);
		const { coordinator } = speculativeCoordinator(tool, { host: { authorize: () => ({ allowed: true }) } });
		const parent = await admitRead(coordinator, tool, "parent", "/tmp/parent.txt");
		await coordinator.finalizeAdmissions();
		await parentStarted.promise;
		const child = await admitRead(coordinator, tool, "child", "/tmp/child.txt", ["parent"]);

		const childCommitPromise = child?.commit({ path: "/tmp/child.txt" });
		await Bun.sleep(5);
		releaseParent.resolve();

		await expect(childCommitPromise).resolves.toBeUndefined();
		await expect(parent?.outcome).rejects.toThrow("parent failed");
		expect(speculativeExecutions).toEqual(["/tmp/parent.txt"]);
		await coordinator.close("test complete");
	});

	it("unblocks a claimed candidate when claim signal aborts before captureEvidence settles", async () => {
		const { tool } = setup();
		const captureStarted = Promise.withResolvers<void>();
		const releaseCapture = Promise.withResolvers<void>();
		const discarded: string[] = [];
		const { context, loopConfig, coordinator } = speculativeCoordinator(tool, {
			host: {
				authorize: () => ({ allowed: true }),
				async captureEvidence() {
					captureStarted.resolve();
					await releaseCapture.promise;
					return true;
				},
				discard: ({ candidateId }) => void discarded.push(candidateId),
			},
		});
		const toolCall = {
			type: "toolCall" as const,
			id: "aborted-claim",
			name: "read",
			arguments: { path: "/tmp/slow.png" },
		};
		coordinator.admitFinalized(context, toolCall, loopConfig, undefined);
		await coordinator.finalizeAdmissions();
		await captureStarted.promise;

		const abortController = new AbortController();
		const claimPromise = coordinator.claim(
			tool,
			toolCall,
			{ path: "/tmp/slow.png" },
			undefined,
			abortController.signal,
		);
		await Bun.sleep(5);
		abortController.abort(new Error("cancelled"));

		await expect(claimPromise).rejects.toThrow("cancelled");
		expect(discarded).toEqual(["aborted-claim"]);
		releaseCapture.resolve();
		await coordinator.close("test complete");
	});
});

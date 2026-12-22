import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	AgentLifecycleManager,
	LAUNCH_CLEANUP_DEADLINE_MS,
	releaseLaunchAfter,
} from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { runIsolatedSubprocess } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import { taskResult } from "../helpers/Ucodingagen10";
import { executorOptions, fakeSession, mockCreateAgentSession } from "../helpers/ucodingagen9";

const OWNER = "SameIdOwner";
let artifactsDir: string;

beforeEach(async () => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-launch-reservation-"));
});

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	await fs.rm(artifactsDir, { recursive: true, force: true });
});

/** A live agent holding `OWNER`, with its output file written. */
async function liveOwner() {
	const outputPath = path.join(artifactsDir, `${OWNER}.md`);
	await Bun.write(outputPath, "The owner's report.\n");
	const ref = AgentRegistry.global().register({
		id: OWNER,
		displayName: "task",
		kind: "sub",
		session: fakeSession().session,
		sessionFile: path.join(artifactsDir, `${OWNER}.jsonl`),
		status: "running",
		history: { outputPath },
	});
	return { ref, outputPath };
}

describe("launch reservations", () => {
	it("admit one launch per id, never over a live agent, and release only to their token", () => {
		const registry = AgentRegistry.global();
		const token = registry.reserveLaunch("Free")!;
		expect(token).toBeString();
		expect(registry.reserveLaunch("Free")).toBeUndefined();
		expect(registry.reserveLaunch("Free", token)).toBe(token);
		expect(registry.reserveLaunch("Free", "other")).toBeUndefined();
		registry.releaseLaunch("Free", "other");
		expect(registry.reserveLaunch("Free")).toBeUndefined();
		registry.releaseLaunch("Free", token);
		expect(registry.reserveLaunch("Free")).toBeString();

		registry.register({
			id: "Live",
			displayName: "task",
			kind: "sub",
			session: fakeSession().session,
			status: "running",
		});
		expect(registry.reserveLaunch("Live")).toBeUndefined();
		// A parked agent with no session may be a dead corpse: the launch's reclaim check decides.
		registry.register({ id: "Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
		expect(registry.reserveLaunch("Parked")).toBeString();
	});

	it("release a launch's id once its cleanup settles, or at the deadline when it hangs", async () => {
		vi.useFakeTimers();
		const registry = AgentRegistry.global();
		const settled = Promise.withResolvers<void>();
		const quick = registry.reserveLaunch("Quick")!;
		releaseLaunchAfter(registry, "Quick", quick, settled.promise);
		const hung = registry.reserveLaunch("Hung")!;
		releaseLaunchAfter(registry, "Hung", hung, new Promise(() => {}));

		expect(registry.reserveLaunch("Quick")).toBeUndefined();
		settled.resolve();
		await settled.promise;
		expect(registry.reserveLaunch("Quick")).toBeString();

		vi.advanceTimersByTime(LAUNCH_CLEANUP_DEADLINE_MS - 1);
		expect(registry.reserveLaunch("Hung")).toBeUndefined();
		vi.advanceTimersByTime(1);
		expect(registry.reserveLaunch("Hung")).toBeString();
	});
});

it("a finished run names its agent right before it hands it to the lifecycle", async () => {
	const { session } = fakeSession();
	mockCreateAgentSession(() => {
		AgentRegistry.global().register({ id: "Kept", displayName: "task", kind: "sub", session, status: "running" });
		return session;
	});
	let handedOver: AgentRef | undefined;
	let adoptedYet: boolean | undefined;
	await runSubprocess(
		executorOptions({
			id: "Kept",
			artifactsDir,
			onAdopting: agent => {
				handedOver = agent;
				adoptedYet = AgentLifecycleManager.global().has("Kept", agent);
			},
		}),
	);
	expect(handedOver).toBe(AgentRegistry.global().get("Kept"));
	expect(adoptedYet).toBe(false);
	expect(AgentLifecycleManager.global().has("Kept", handedOver)).toBe(true);
});

describe("a launch refused for an id a live agent holds", () => {
	it("creates no session and leaves the owner's output and record as they were", async () => {
		const { ref, outputPath } = await liveOwner();
		const create = mockCreateAgentSession(fakeSession().session);
		const result = await runSubprocess(executorOptions({ id: OWNER, artifactsDir }));
		expect(result.exitCode).not.toBe(0);
		expect(result.error).toContain("already owned");
		expect(create).not.toHaveBeenCalled();
		expect(await Bun.file(outputPath).text()).toBe("The owner's report.\n");
		expect(await Bun.file(path.join(artifactsDir, `${OWNER}.json`)).exists()).toBe(false);
		expect(AgentRegistry.global().get(OWNER)).toBe(ref);
		expect(ref.history?.outputPath).toBe(outputPath);
	});

	it("opens no isolated workspace in the owner's slot", async () => {
		await liveOwner();
		const openWorkspace = vi.fn();
		const result = await runIsolatedSubprocess({
			baseOptions: executorOptions({ id: OWNER, cwd: "/repo", artifactsDir }),
			context: { repoRoot: "/repo" },
			openWorkspace,
			agentId: OWNER,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => ({
				...taskResult(OWNER, "task", { output: "", durationMs: 0, requests: 0 }),
				exitCode: 1,
				error: String(error),
			}),
		});
		expect(result.error).toContain("already owned");
		expect(openWorkspace).not.toHaveBeenCalled();
	});
});

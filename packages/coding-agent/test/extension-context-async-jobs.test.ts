import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ASYNC_JOB_LABEL_MAX_CHARS, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	capExtensionJobOutcome,
	startExtensionJob,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/async-jobs";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionAsyncJobAccess,
	ExtensionAsyncJobRunContext,
	ExtensionContext,
	ExtensionRuntime,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncResultEntry } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveArtifactSpillThreshold } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function createRunner(asyncJobs?: ExtensionAsyncJobAccess): ExtensionRunner {
	const runtime = { flagValues: new Map(), pendingProviderRegistrations: [] } as unknown as ExtensionRuntime;
	return new ExtensionRunner(
		[],
		runtime,
		"/tmp",
		{ getCwd: () => "/tmp" } as never,
		{} as never,
		undefined,
		undefined,
		undefined,
		asyncJobs,
	);
}

describe("ExtensionContext async job access", () => {
	it("defaults to null and no-op cancel outside a session", () => {
		const ctx = createRunner().createContext();
		expect(ctx.getAsyncJobSnapshot()).toBeNull();
		expect(ctx.cancelAsyncJob("job-1")).toBe(false);
		expect(ctx.startAsyncJob).toBeUndefined();
		expect(ctx.startAgent).toBeUndefined();
	});

	it("cancels through the owning session", () => {
		const cancelled: string[] = [];
		const ctx = createRunner({
			getSnapshot: () => null,
			cancel: id => {
				cancelled.push(id);
				return id === "job-1";
			},
		}).createContext();

		expect(ctx.cancelAsyncJob("job-1")).toBe(true);
		expect(ctx.cancelAsyncJob("job-2")).toBe(false);
		expect(cancelled).toEqual(["job-1", "job-2"]);
	});
});

// Extensions that run work elsewhere (a remote host, a job queue) start it as a session job
// so the agent can `wait` on it, cancel it, and receive its result like a native background job.
describe("ExtensionContext.startAsyncJob", () => {
	let tempDir: string;
	let session: AgentSession | undefined;
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-ext-async-jobs-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	async function extensionContext(settings = Settings.isolated()): Promise<ExtensionContext> {
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		let seen: ExtensionContext | undefined;
		({ session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml")),
			settings,
			sessionManager: SessionManager.inMemory(),
			disableExtensionDiscovery: true,
			extensions: [
				pi => {
					pi.on("before_agent_start", (_event, ctx) => {
						seen = ctx;
					});
				},
			],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		}));
		await session!.extensionRunner!.emitBeforeAgentStart("hi", undefined, []);
		return seen!;
	}

	/** Resolves with each async-result delivery to the session agent, in order. */
	function captureDeliveries(count: number): Promise<AsyncResultEntry[]> {
		const entries: AsyncResultEntry[] = [];
		const done = Promise.withResolvers<AsyncResultEntry[]>();
		const enqueue = session!.yieldQueue.enqueueWithReceipt.bind(session!.yieldQueue);
		vi.spyOn(session!.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
			if (kind !== "async-result") return enqueue(kind, entry);
			entries.push(entry as AsyncResultEntry);
			if (entries.length === count) done.resolve(entries);
			return Promise.resolve();
		});
		return done.promise;
	}

	it("runs a job the session lists and delivers its result to the owning agent once", async () => {
		const ctx = await extensionContext();
		const deliveries = captureDeliveries(1);
		const gate = Promise.withResolvers<string>();
		const progressed = Promise.withResolvers<void>();
		const jobId = ctx.startAsyncJob!(
			"remote build",
			async ({ reportProgress }) => {
				await reportProgress("compiling");
				progressed.resolve();
				return await gate.promise;
			},
			{ intent: "Build on the remote host" },
		);

		await progressed.promise;
		expect(session!.getAsyncJobSnapshot()?.running).toMatchObject([
			{ id: jobId, type: "extension", label: "remote build", intent: "Build on the remote host" },
		]);
		expect(session!.asyncJobManager!.getJob(jobId)).toMatchObject({ ownerId: "Main", progressText: "compiling" });

		gate.resolve("REMOTE BUILD GREEN");
		const [entry] = await deliveries;
		expect(entry).toMatchObject({ jobId, result: "REMOTE BUILD GREEN" });
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("completed");
		expect(session!.getAsyncJobSnapshot()?.running).toEqual([]);
	});

	it("holds a delivery group's results until its last job settles, then delivers them together", async () => {
		const ctx = await extensionContext();
		const delivered: string[] = [];
		const enqueue = session!.yieldQueue.enqueueWithReceipt.bind(session!.yieldQueue);
		vi.spyOn(session!.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
			if (kind !== "async-result") return enqueue(kind, entry);
			delivered.push((entry as AsyncResultEntry).jobId);
			return Promise.resolve();
		});
		const first = Promise.withResolvers<string>();
		const last = Promise.withResolvers<string>();
		const firstId = ctx.startAsyncJob!("shard 1", () => first.promise, { deliveryGroup: "shards" });
		const lastId = ctx.startAsyncJob!("shard 2", () => last.promise, { deliveryGroup: "shards" });
		const manager = session!.asyncJobManager!;

		first.resolve("SHARD 1 DONE");
		await manager.getJob(firstId)?.promise;
		await manager.drainDeliveries({ timeoutMs: 200 });
		expect(delivered).toEqual([]);

		last.resolve("SHARD 2 DONE");
		await manager.getJob(lastId)?.promise;
		await manager.drainDeliveries({ timeoutMs: 2_000 });
		expect(delivered).toEqual([firstId, lastId]);
	});

	it("fails the job with the rejection's message", async () => {
		const ctx = await extensionContext();
		const deliveries = captureDeliveries(1);
		const jobId = ctx.startAsyncJob!("remote test", async () => {
			throw new Error("3 tests failed");
		});

		await deliveries;
		expect(session!.asyncJobManager!.getJob(jobId)).toMatchObject({ status: "failed", errorText: "3 tests failed" });
	});

	it("gives a job started from an advisor-scoped context to the session's agent", async () => {
		await extensionContext();
		const advisorCtx = session!.extensionRunner!.createContext(undefined, undefined, {
			kind: "sub",
			id: "advisor",
			name: "advisor",
			depth: 0,
			parentId: "Main",
		});
		const gate = Promise.withResolvers<string>();
		const jobId = advisorCtx.startAsyncJob!("advisor hook job", () => gate.promise);

		expect(session!.asyncJobManager!.getJob(jobId)?.ownerId).toBe("Main");
		expect(session!.cancelAsyncJob(jobId)).toBe(true);
		gate.resolve("unused");
	});

	it("stores an extension-supplied label and intent as one bounded, escape-free line each", async () => {
		const ctx = await extensionContext();
		const gate = Promise.withResolvers<string>();
		const jobId = ctx.startAsyncJob!(`\u001b[2Jbuild\n\ttarget ${"x".repeat(300)}`, () => gate.promise, {
			intent: `ship\u001b[31m\n\nrelease ${"y".repeat(300)}`,
		});

		const job = session!.getAsyncJobSnapshot()!.running.find(row => row.id === jobId)!;
		expect(job.label).toStartWith("build target xxx");
		expect(job.intent).toStartWith("ship release yyy");
		for (const text of [job.label, job.intent!]) {
			expect(text).not.toContain("\n");
			expect(text).not.toContain("\u001b");
			expect(text.length).toBeLessThanOrEqual(ASYNC_JOB_LABEL_MAX_CHARS);
		}
		gate.resolve("unused");
	});

	it("names a job whose label has no slug after its kind, not after a subagent", async () => {
		const ctx = await extensionContext();
		const gate = Promise.withResolvers<string>();
		const jobId = ctx.startAsyncJob!("!!! ???", () => gate.promise);

		expect(jobId).toStartWith("extension");
		gate.resolve("unused");
	});

	it("keeps only the tail of an oversized progress report, as a background bash job's output does", async () => {
		const ctx = await extensionContext();
		const gate = Promise.withResolvers<string>();
		const progressed = Promise.withResolvers<void>();
		const log = Array.from({ length: 20_000 }, (_, line) => `remote log line ${line}`).join("\n");
		const jobId = ctx.startAsyncJob!("remote log", async ({ reportProgress }) => {
			await reportProgress(log);
			progressed.resolve();
			return await gate.promise;
		});

		await progressed.promise;
		const progress = session!.asyncJobManager!.getJob(jobId)!.progressText!;
		expect(Buffer.byteLength(progress)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
		expect(progress.split("\n").length).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
		expect(progress).toEndWith("remote log line 19999");
		gate.resolve("unused");
	});

	it("caps an oversized result and failure message and keeps the full text as an artifact", async () => {
		const ctx = await extensionContext();
		const deliveries = captureDeliveries(2);
		const output = Array.from({ length: 50_000 }, (_, line) => `remote output line ${line}`).join("\n");
		const done = ctx.startAsyncJob!("remote build", async () => output);
		const failed = ctx.startAsyncJob!("remote test", async () => {
			throw new Error(output);
		});

		await deliveries;
		const manager = session!.asyncJobManager!;
		for (const text of [manager.getJob(done)!.resultText!, manager.getJob(failed)!.errorText!]) {
			expect(Buffer.byteLength(text)).toBeLessThanOrEqual(resolveArtifactSpillThreshold(undefined));
			expect(text).toStartWith("remote output line 0\n");
			expect(text).toContain("elided");
			expect(text).toContain("remote output line 49999");
			const artifactId = /local:\/\/([^\s\]:]+)\.log/.exec(text)?.[1];
			const artifactPath = await session!.sessionManager.getArtifactPath(artifactId!);
			expect(await Bun.file(artifactPath!).text()).toBe(output);
		}
	});

	it("caps a result at the configured spill threshold itself", async () => {
		const ctx = await extensionContext(Settings.isolated({ "tools.artifactSpillThreshold": 1 }));
		const deliveries = captureDeliveries(1);
		// About 2 KB: over a 1 KB threshold, under the threshold plus the slack `bash` adds.
		const output = Array.from({ length: 100 }, (_, line) => `remote output line ${line}`).join("\n");
		const jobId = ctx.startAsyncJob!("remote build", async () => output);

		await deliveries;
		const text = session!.asyncJobManager!.getJob(jobId)!.resultText!;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
		expect(text).toContain("elided");
	});

	it("aborts the job's signal when the agent cancels it, and delivers nothing", async () => {
		const ctx = await extensionContext();
		const aborted = Promise.withResolvers<boolean>();
		const jobId = ctx.startAsyncJob!("remote watch", async ({ signal, isShutdown }) => {
			signal.addEventListener("abort", () => aborted.resolve(isShutdown()), { once: true });
			await new Promise(() => {});
			return "unreachable";
		});

		expect(ctx.cancelAsyncJob(jobId)).toBe(true);
		expect(await aborted.promise).toBe(false);
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
		expect(session!.asyncJobManager!.hasPendingDeliveries({ ownerId: "Main" })).toBe(false);
	});
});

describe("startExtensionJob", () => {
	const host = (manager: AsyncJobManager, saveArtifact: (full: string) => Promise<string | undefined>) => ({
		manager,
		ownerId: "Main",
		settings: Settings.isolated({ "tools.artifactSpillThreshold": 1 }),
		sessionManager: { saveArtifact },
	});

	it("rethrows a failure that fits as the same error, and wraps a capped one with it as the cause", async () => {
		const cap = { maxBytes: 1024 };
		const small = new Error("small failure");
		const large = new Error("x\n".repeat(5000));
		await expect(capExtensionJobOutcome(() => Promise.reject(small), cap)).rejects.toBe(small);
		const capped = await capExtensionJobOutcome(() => Promise.reject(large), cap).catch((error: unknown) => error);
		expect(capped).not.toBe(large);
		expect((capped as Error).message).toContain("elided");
		expect((capped as Error).cause).toBe(large);
	});

	it("still caps a result, and logs, when its artifact cannot be saved", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const manager = new AsyncJobManager({});
		const id = startExtensionJob(
			host(manager, async () => {
				throw new Error("disk full");
			}),
			"job",
			async () => "y\n".repeat(5000),
		);
		await manager.getJob(id)!.promise;
		const text = manager.getJob(id)!.resultText!;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1024);
		expect(text).not.toContain("local://");
		expect(warn).toHaveBeenCalledWith("Failed to persist extension job output artifact", { error: "disk full" });
		warn.mockRestore();
		await manager.dispose();
	});

	it("reports a teardown abort as shutdown", async () => {
		const manager = new AsyncJobManager({});
		const seen = Promise.withResolvers<ExtensionAsyncJobRunContext>();
		startExtensionJob(
			host(manager, async () => undefined),
			"job",
			job => {
				seen.resolve(job);
				return new Promise(() => {});
			},
		);
		const job = await seen.promise;
		await manager.dispose({ timeoutMs: 10 });
		expect(job.signal.aborted).toBe(true);
		expect(job.isShutdown()).toBe(true);
	});
});

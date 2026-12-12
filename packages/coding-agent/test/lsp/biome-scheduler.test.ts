import { describe, expect, test } from "bun:test";
import { disposeBiomeScans, nextBiomeRequest, scheduleBiomeScan } from "../../src/lsp/clients/biome-scheduler";
import { LspSession } from "../../src/lsp/session";
import type { Diagnostic } from "../../src/lsp/types";

const finding: Diagnostic = {
	message: "latest configured finding",
	severity: 1,
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};

describe("Biome process-wide scheduling", () => {
	test("serializes projects, coalesces pending consumers and cancels queued work without starting it", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<Diagnostic[]>();
		const attempts: string[] = [];
		const firstOwner = {};
		const secondOwner = {};
		const cancelled = new AbortController();
		const queued = new AbortController();
		const active = scheduleBiomeScan(firstOwner, nextBiomeRequest(), "project-a/a.ts", "a", "project-a", () => {
			attempts.push("a");
			started.resolve();
			return release.promise;
		});
		await started.promise;
		const run = async () => {
			attempts.push("b");
			return [finding];
		};
		const abandoned = scheduleBiomeScan(
			firstOwner,
			nextBiomeRequest(),
			"project-b/b.ts",
			"b",
			"project-b",
			run,
			cancelled.signal,
		).catch(error => String(error));
		const surviving = scheduleBiomeScan(secondOwner, nextBiomeRequest(), "project-b/b.ts", "b", "project-b", run);
		const neverStarted = scheduleBiomeScan(
			firstOwner,
			nextBiomeRequest(),
			"project-b/c.ts",
			"c",
			"project-b",
			async () => {
				attempts.push("c");
				return [];
			},
			queued.signal,
		).catch(error => String(error));
		try {
			cancelled.abort(new Error("one consumer cancelled"));
			queued.abort(new Error("queued request cancelled"));
			expect(await abandoned).toMatch(/cancelled/);
			expect(await neverStarted).toMatch(/cancelled/);
			expect(attempts).toEqual(["a"]);
			release.resolve([]);
			await active;
			expect(await surviving).toEqual([finding]);
			expect(attempts).toEqual(["a", "b"]);
			// A later request must attempt again even with identical target bytes.
			await scheduleBiomeScan(secondOwner, nextBiomeRequest(), "project-b/b.ts", "b", "project-b", run);
			expect(attempts).toEqual(["a", "b", "b"]);
		} finally {
			release.resolve([]);
			await Promise.allSettled([active, abandoned, surviving, neverStarted]);
			await Promise.all([disposeBiomeScans(firstOwner), disposeBiomeScans(secondOwner)]);
		}
	});

	test("supersession holds the slot until the old tree's cleanup has joined", async () => {
		const owner = {};
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const exited = Promise.withResolvers<void>();
		const events: string[] = [];
		const old = scheduleBiomeScan(owner, nextBiomeRequest(), "target.ts", "old", "project", async signal => {
			events.push("old started");
			started.resolve();
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			await exited.promise;
			events.push("old exited");
			signal.throwIfAborted();
			return [];
		}).catch(error => String(error));
		await started.promise;
		const latest = scheduleBiomeScan(owner, nextBiomeRequest(), "target.ts", "new", "project", async () => {
			events.push("latest started");
			return [finding];
		});
		try {
			await aborted.promise;
			expect(events).toEqual(["old started"]);
			exited.resolve();
			expect(await old).toMatch(/superseded/);
			expect(await latest).toEqual([finding]);
			expect(events).toEqual(["old started", "old exited", "latest started"]);
		} finally {
			exited.resolve();
			await Promise.allSettled([old, latest]);
			await disposeBiomeScans(owner);
		}
	});

	test("unchanged targets do not join an active dependency/configuration snapshot", async () => {
		const owner = {};
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let projectState = "old dependency and configuration";
		const attempts: string[] = [];
		const active = scheduleBiomeScan(owner, nextBiomeRequest(), "unchanged.ts", "same bytes", "project", async () => {
			const snapshot = projectState;
			attempts.push(snapshot);
			started.resolve();
			await release.promise;
			return [{ ...finding, message: snapshot }];
		});
		await started.promise;
		projectState = "new dependency and configuration";
		const latest = scheduleBiomeScan(owner, nextBiomeRequest(), "unchanged.ts", "same bytes", "project", async () => {
			attempts.push(projectState);
			return [{ ...finding, message: projectState }];
		});
		try {
			release.resolve();
			expect((await active)[0]?.message).toBe("old dependency and configuration");
			expect((await latest)[0]?.message).toBe("new dependency and configuration");
			expect(attempts).toEqual(["old dependency and configuration", "new dependency and configuration"]);
		} finally {
			release.resolve();
			await Promise.allSettled([active, latest]);
			await disposeBiomeScans(owner);
		}
	});

	test("a same-state request under another identity queues behind the active scan instead of cancelling it", async () => {
		const owner = {};
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const events: string[] = [];
		// Two configurations resolve different executables or arguments for the same unchanged bytes.
		const first = scheduleBiomeScan(
			owner,
			nextBiomeRequest(),
			"identity.ts",
			"unchanged",
			"identity-a",
			async signal => {
				events.push("a started");
				signal.addEventListener("abort", () => events.push("a aborted"), { once: true });
				started.resolve();
				await release.promise;
				events.push("a finished");
				return [{ ...finding, message: "a" }];
			},
		);
		await started.promise;
		const second = scheduleBiomeScan(
			owner,
			nextBiomeRequest(),
			"identity.ts",
			"unchanged",
			"identity-b",
			async () => {
				events.push("b started");
				return [{ ...finding, message: "b" }];
			},
		);
		try {
			release.resolve();
			expect((await first)[0]?.message).toBe("a");
			expect((await second)[0]?.message).toBe("b");
			expect(events).toEqual(["a started", "a finished", "b started"]);
		} finally {
			release.resolve();
			await Promise.allSettled([first, second]);
			await disposeBiomeScans(owner);
		}
	});

	test("a request made before a newer state's request cannot cancel the newer scan", async () => {
		const target = "/biome-request-order/target.ts";
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let newerSignal: AbortSignal | undefined;
		// The older request read the target first, but is admitted after the newer one.
		const older = nextBiomeRequest();
		const newer = scheduleBiomeScan({}, nextBiomeRequest(), target, "y", "identity", async signal => {
			newerSignal = signal;
			started.resolve();
			await release.promise;
			return [{ ...finding, message: "y" }];
		}).then(
			diagnostics => diagnostics.map(diagnostic => diagnostic.message),
			error => String(error),
		);
		await started.promise;
		try {
			const stale = scheduleBiomeScan({}, older, target, "x", "identity", async () => [
				{ ...finding, message: "x" },
			]).then(
				() => "completed",
				error => String(error),
			);
			expect(newerSignal?.aborted).toBe(false);
			release.resolve();
			expect(await stale).toMatch(/superseded by a newer target state/);
			expect(await newer).toEqual(["y"]);
		} finally {
			release.resolve();
			await newer;
		}
	});

	test("session disposal joins its cancelled work while another session's queued request survives", async () => {
		const session = new LspSession();
		const started = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const pending = session
			.run(undefined, signal =>
				scheduleBiomeScan(
					{},
					nextBiomeRequest(),
					"disposed.ts",
					"a",
					"project",
					async scanSignal => {
						started.resolve();
						scanSignal.addEventListener("abort", () => aborted.resolve(), { once: true });
						await cleanup.promise;
						scanSignal.throwIfAborted();
						return [];
					},
					signal,
				),
			)
			.catch(error => String(error));
		await started.promise;
		const next = scheduleBiomeScan({}, nextBiomeRequest(), "survivor.ts", "b", "project", async () => [finding]);
		let disposed = false;
		const disposal = session.dispose().then(() => {
			disposed = true;
		});
		try {
			await aborted.promise;
			expect(disposed).toBe(false);
			cleanup.resolve();
			await disposal;
			expect(await pending).toMatch(/disposed/);
			expect(await next).toEqual([finding]);
		} finally {
			cleanup.resolve();
			await Promise.allSettled([pending, next, disposal]);
		}
	});
});

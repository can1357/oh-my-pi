import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { clearLinterClientCache } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import { scheduleBiomeScan } from "../../src/lsp/clients/biome-scheduler";
import * as lspClient from "../../src/lsp/client";
import * as lspConfig from "../../src/lsp/config";
import { DeferredDiagnostics } from "../../src/lsp/deferred-diagnostics";
import { getDiagnosticsForFile } from "../../src/lsp/diagnostics";
import { getDiagnosticsLedger } from "../../src/lsp/diagnostics-ledger";
import { LspSession } from "../../src/lsp/session";
import { LspTool } from "../../src/lsp/tool";
import type { Diagnostic, LinterClient, ServerConfig } from "../../src/lsp/types";
import type { DeferredDiagnosticsEntry, ToolSession } from "../../src/tools";
import { type FileDiagnosticsResult, FileFormatResult } from "../../src/tools/details/lsp";
import { formatOutputNotice } from "../../src/tools/output-meta-format";
import { WriteTool } from "../../src/tools/write";

let temp: TempDir;
let cwd: string;

beforeEach(() => {
	temp = TempDir.createSync("omp-diagnostic-lifecycle-");
	cwd = temp.path();
});
afterEach(async () => {
	await clearLinterClientCache(cwd);
	lspConfig.configCache.delete(cwd);
	vi.restoreAllMocks();
	await temp.remove();
});

const finding: Diagnostic = {
	message: "healthy server finding",
	severity: 1,
	range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
};

function server(lint: LinterClient["lint"]): ServerConfig {
	return {
		command: "lifecycle-fixture",
		fileTypes: [".ts"],
		rootMarkers: [],
		createClient: () => ({ format: async (_file, content) => content, lint }),
	};
}

function sessionFixture() {
	const queued: DeferredDiagnosticsEntry[] = [];
	const changes: Array<() => void> = [];
	const disposers: Array<() => void> = [];
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"lsp.formatOnWrite": false,
			"lsp.diagnosticsOnWrite": true,
			"lsp.diagnosticsDeduplicate": true,
		}),
		queueDeferredDiagnostics: entry => queued.push(entry),
		registerSessionChangeCallback: callback => {
			changes.push(callback);
		},
		registerDisposeCallback: callback => {
			disposers.push(callback);
		},
	};
	return { session, queued, changes, disposers };
}

function selectServers(servers: Array<[string, ServerConfig]>): void {
	vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: Object.fromEntries(servers) });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue(servers);
	vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
}

describe("incomplete diagnostic outcomes", () => {
	test.each([false, true])(
		"retains server failures beside a successful report (findings: %s), inline and explicitly",
		async withFindings => {
			const target = path.join(cwd, "target.ts");
			await Bun.write(target, "export const value = 1;\n");
			const servers: Array<[string, ServerConfig]> = [
				["healthy", server(async () => (withFindings ? [finding] : []))],
				[
					"biome",
					server(async () => {
						throw new Error("native scan was killed");
					}),
				],
			];
			selectServers(servers);
			const automatic = await getDiagnosticsForFile(target, cwd, servers);
			expect(automatic?.messages.length).toBe(withFindings ? 1 : 0);
			expect(automatic?.incomplete).toEqual([{ server: "biome", reason: "native scan was killed" }]);
			expect(automatic?.summary).toContain("diagnostics incomplete: biome: native scan was killed");
			const explicit = await new LspTool(sessionFixture().session).execute("mixed", {
				action: "diagnostics",
				file: target,
			});
			const text = explicit.content
				.filter(part => part.type === "text")
				.map(part => part.text)
				.join("\n");
			if (withFindings) expect(text).toContain(finding.message);
			expect(text).toContain("biome: native scan was killed");
			expect(text).not.toContain("OK");
			expect(explicit.details?.incomplete).toEqual([{ server: "biome", reason: "native scan was killed" }]);
		},
	);

	test("a sole failed automatic scan remains in the model-facing mutation notice", async () => {
		selectServers([
			[
				"biome",
				server(async () => {
					throw new Error("unusable native report");
				}),
			],
		]);
		const { session } = sessionFixture();
		const result = await new WriteTool(session).execute("failed", {
			path: path.join(cwd, "failed.ts"),
			content: "export const value = 1;\n",
		});
		expect(result.details?.diagnostics?.messages).toEqual([]);
		expect(result.details?.diagnostics?.incomplete).toEqual([{ server: "biome", reason: "unusable native report" }]);
		const notice = formatOutputNotice(result.details?.meta);
		expect(notice).toContain("biome: unusable native report");
		expect(notice).not.toContain("OK");
	});

	test("tool abort reaches already-deferred work and delivers its incomplete-only outcome", async () => {
		// Only the inline race is virtual: no socket or native process runs in this test.
		vi.spyOn(Bun, "sleep").mockImplementation((() => Promise.resolve()) as typeof Bun.sleep);
		const pending = Promise.withResolvers<Diagnostic[]>();
		let aborted = false;
		selectServers([
			[
				"biome",
				server((_target, signal) => {
					signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							pending.reject(signal.reason);
						},
						{ once: true },
					);
					return pending.promise;
				}),
			],
		]);
		const delivered = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const { session } = sessionFixture();
		session.queueDeferredDiagnostics = entry => delivered.resolve(entry);
		const controller = new AbortController();
		await new WriteTool(session).execute(
			"deferred-abort",
			{
				path: path.join(cwd, "deferred.ts"),
				content: "export const value = 1;\n",
			},
			controller.signal,
		);
		controller.abort(new Error("tool aborted"));
		const late = await delivered.promise;
		expect(aborted).toBe(true);
		expect(late.messages).toEqual([]);
		expect(late.summary).toContain("biome");
		expect(late.summary).toMatch(/abort|cancel/i);
		expect(late.isStale()).toBe(false);
	});

	test.each(["inline", "deferred"] as const)(
		"retains healthy findings and cancelled Biome context in %s writes without a session change",
		async delivery => {
			if (delivery === "deferred") {
				vi.spyOn(Bun, "sleep").mockImplementation((() => Promise.resolve()) as typeof Bun.sleep);
			}
			await Bun.write(path.join(cwd, "biome.json"), "{}\n");
			selectServers([
				["healthy", server(async () => [finding])],
				[
					"biome",
					{
						command: process.execPath,
						fileTypes: [".ts"],
						rootMarkers: ["biome.json"],
						createClient: BiomeClient.create,
					},
				],
			]);
			const started = Promise.withResolvers<void>();
			const aborted = Promise.withResolvers<void>();
			const cleanup = Promise.withResolvers<void>();
			// Keep real project selection, owned dispatch, scheduling and aggregation.
			// Only native execution is held at its method boundary.
			const native = vi.spyOn(biomeProcess, "runBiome").mockImplementation(async (_args, _cwd, _command, signal) => {
				if (!signal) throw new Error("Owned Biome scan requires a cancellation signal");
				started.resolve();
				signal.addEventListener("abort", () => aborted.resolve(), { once: true });
				await cleanup.promise;
				signal.throwIfAborted();
				return { stdout: '{"diagnostics":[]}', stderr: "", exitCode: 0, ok: true };
			});
			const owner = new LspSession();
			const lifetime = owner.signal;
			const delivered = Promise.withResolvers<DeferredDiagnosticsEntry>();
			const { session } = sessionFixture();
			session.lspSession = owner;
			session.queueDeferredDiagnostics = delivery === "deferred" ? entry => delivered.resolve(entry) : undefined;
			const write = new WriteTool(session).execute("accepted-before-eof", {
				path: path.join(cwd, "accepted.ts"),
				content: "export const value = 1;\n",
			});
			let cancellation: Promise<void> | undefined;
			try {
				await started.promise;
				if (delivery === "deferred") expect((await write).details?.diagnostics).toBeUndefined();
				let joined = false;
				cancellation = owner.cancelRequests().then(() => {
					joined = true;
				});
				await aborted.promise;
				expect(joined).toBe(false);
				expect(lifetime.aborted).toBe(false);
				cleanup.resolve();
				await cancellation;
				const result = await write;
				const report = delivery === "deferred" ? await delivered.promise : result.details?.diagnostics;
				expect(report?.messages.some(message => message.includes(finding.message))).toBe(true);
				expect(report?.incomplete).toEqual([{ server: "biome", reason: expect.stringMatching(/cancel/i) }]);
				expect(report?.summary).toContain("biome");
				expect(report?.summary).toMatch(/cancel/i);
				if (delivery === "deferred") expect((await delivered.promise).isStale()).toBe(false);
				else expect(formatOutputNotice(result.details?.meta)).toMatch(/biome.*cancel/i);

				// Work accepted during the drain gets a fresh request cohort, not
				// a permanently disposed session or an absent Biome configuration.
				const later = await new WriteTool({ ...session, queueDeferredDiagnostics: undefined }).execute(
					"accepted-during-drain",
					{ path: path.join(cwd, "later.ts"), content: "export const later = 1;\n" },
				);
				expect(later.details?.diagnostics?.messages.some(message => message.includes(finding.message))).toBe(true);
				expect(later.details?.diagnostics?.incomplete).toBeUndefined();
				expect(native).toHaveBeenCalledTimes(2);
			} finally {
				cleanup.resolve();
				owner.abort();
				await Promise.allSettled([write, cancellation]);
				await owner.dispose();
			}
		},
	);

	test("keeps an in-flight inline write report when its session owner is disposed", async () => {
		await Bun.write(path.join(cwd, "biome.json"), "{}\n");
		selectServers([
			["healthy", server(async () => [finding])],
			[
				"biome",
				{
					command: process.execPath,
					fileTypes: [".ts"],
					rootMarkers: ["biome.json"],
					createClient: BiomeClient.create,
				},
			],
		]);
		const started = Promise.withResolvers<void>();
		vi.spyOn(biomeProcess, "runBiome").mockImplementation(async (_args, _cwd, _command, signal) => {
			if (!signal) throw new Error("Owned Biome scan requires a cancellation signal");
			started.resolve();
			await new Promise((_, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
			);
			throw new Error("unreachable");
		});
		const owner = new LspSession();
		const { session } = sessionFixture();
		session.lspSession = owner;
		session.queueDeferredDiagnostics = undefined;
		const write = new WriteTool(session).execute("disposed-owner", {
			path: path.join(cwd, "disposed.ts"),
			content: "export const value = 1;\n",
		});
		try {
			await started.promise;
			await owner.dispose();
			const report = (await write).details?.diagnostics;
			// The write's own result must not read as unchecked when native work is cancelled.
			expect(report?.messages.some(message => message.includes(finding.message))).toBe(true);
			expect(report?.incomplete).toEqual([{ server: "biome", reason: expect.stringMatching(/dispos/i) }]);
		} finally {
			owner.abort();
			await Promise.allSettled([write]);
		}
	});

	test("keeps another session's shared Biome consumer alive when native requests are cancelled", async () => {
		await Bun.write(path.join(cwd, "biome.json"), "{}\n");
		const target = path.join(cwd, "shared-native.ts");
		selectServers([
			["healthy", server(async () => [finding])],
			[
				"biome",
				{
					command: process.execPath,
					fileTypes: [".ts"],
					rootMarkers: ["biome.json"],
					createClient: BiomeClient.create,
				},
			],
		]);
		const release = Promise.withResolvers<Diagnostic[]>();
		const blocker = scheduleBiomeScan({}, `${target}.blocker`, "blocker", cwd, () => release.promise);
		const joined = Promise.withResolvers<void>();
		let requests = 0;
		let attempts = 0;
		// Hold both owned requests pending behind a separate scan so they share
		// one attempt. Replace native execution, not runLinterRequest ownership.
		vi.spyOn(BiomeClient.prototype, "lint").mockImplementation((file, signal) => {
			const pending = scheduleBiomeScan(
				{},
				file,
				"unchanged",
				cwd,
				async () => {
					attempts++;
					return [{ ...finding, message: "shared Biome finding" }];
				},
				signal,
			);
			if (++requests === 2) joined.resolve();
			return pending;
		});
		const cancelledOwner = new LspSession();
		const liveOwner = new LspSession();
		const { session } = sessionFixture();
		session.queueDeferredDiagnostics = undefined;
		const args = { path: target, content: "export const value = 1;\n" };
		const cancelled = new WriteTool({ ...session, lspSession: cancelledOwner }).execute("cancelled-session", args);
		const live = new WriteTool({ ...session, lspSession: liveOwner }).execute("live-session", args);
		try {
			await joined.promise;
			await cancelledOwner.cancelRequests();
			const affected = (await cancelled).details?.diagnostics;
			expect(affected?.messages.some(message => message.includes(finding.message))).toBe(true);
			expect(affected?.incomplete).toEqual([{ server: "biome", reason: expect.stringMatching(/cancel/i) }]);
			release.resolve([]);
			const surviving = (await live).details?.diagnostics;
			expect(surviving?.messages.some(message => message.includes("shared Biome finding"))).toBe(true);
			expect(surviving?.incomplete).toBeUndefined();
			expect(attempts).toBe(1);
		} finally {
			release.resolve([]);
			cancelledOwner.abort();
			liveOwner.abort();
			await Promise.allSettled([blocker, cancelled, live]);
			await Promise.all([cancelledOwner.dispose(), liveOwner.dispose()]);
		}
	});

	test("a formatter placeholder does not finalize a still-pending diagnostic fetch", async () => {
		vi.spyOn(Bun, "sleep").mockImplementation((() => Promise.resolve()) as typeof Bun.sleep);
		const pending = Promise.withResolvers<Diagnostic[]>();
		selectServers([["biome", server(() => pending.promise)]]);
		const delivered = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const { session } = sessionFixture();
		session.settings = Settings.isolated({ "lsp.formatOnWrite": true, "lsp.diagnosticsOnWrite": true });
		session.queueDeferredDiagnostics = entry => delivered.resolve(entry);
		const result = await new WriteTool(session).execute("placeholder", {
			path: path.join(cwd, "placeholder.ts"),
			content: "export const value = 1;\n",
		});
		expect(result.details?.diagnostics?.formatter).toBe(FileFormatResult.UNCHANGED);
		pending.reject(new Error("native returned an unusable report"));
		const late = await delivered.promise;
		expect(late.incomplete).toEqual([{ server: "biome", reason: "native returned an unusable report" }]);
		expect(late.isStale()).toBe(false);
	});
});

describe("shared diagnostic ownership and freshness", () => {
	test("cross-tool supersession rejects stale results before they can suppress the latest finding", () => {
		const { session, queued } = sessionFixture();
		const target = path.join(cwd, "shared.ts");
		const old = new DeferredDiagnostics(session).begin(target);
		const latest = new DeferredDiagnostics(session).begin(target);
		const report: FileDiagnosticsResult = {
			messages: ["shared.ts:1:1 [error] finding"],
			summary: "1 error(s)",
			errored: true,
		};
		old.onDeferredDiagnostics(report);
		latest.onDeferredDiagnostics(report);
		expect(old.signal.aborted).toBe(true);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.messages).toEqual(report.messages);
	});

	test.each(["change", "dispose"] as const)(
		"session %s cancels pending work and invalidates queued reports",
		event => {
			const { session, queued, changes, disposers } = sessionFixture();
			const coordinator = new DeferredDiagnostics(session);
			const queuedHandle = coordinator.begin("queued.ts");
			queuedHandle.onDeferredDiagnostics({ messages: ["old finding"], summary: "1 error(s)", errored: true });
			const pending = coordinator.begin("pending.ts");
			for (const callback of event === "change" ? changes : disposers) callback();
			pending.onDeferredDiagnostics({ messages: ["late stale finding"], summary: "1 error(s)", errored: true });
			expect(pending.signal.aborted).toBe(true);
			expect(queued).toHaveLength(1);
			expect(queued[0]?.isStale()).toBe(true);
		},
	);

	test("incomplete attempts cannot clear old findings or lose their reason during deduplication", () => {
		const { session } = sessionFixture();
		const ledger = getDiagnosticsLedger(session);
		const report: FileDiagnosticsResult = {
			messages: ["a.ts:1:1 [error] existing"],
			summary: "1 error(s)",
			errored: true,
		};
		ledger.reduce("a.ts", report);
		ledger.reduce("a.ts", {
			messages: [],
			summary: "incomplete",
			errored: false,
			incomplete: [{ server: "biome", reason: "killed" }],
		});
		const reduced = ledger.reduce("a.ts", { ...report, incomplete: [{ server: "biome", reason: "killed" }] });
		expect(reduced.messages).toEqual([]);
		expect(reduced.summary).toContain("biome: killed");
		ledger.reduce("a.ts", { messages: [], summary: "OK", errored: false });
		expect(ledger.reduce("a.ts", report).messages).toEqual(report.messages);
	});

	test.each(["pending", "queued"] as const)(
		"successful explicit refresh invalidates older %s automatic work without a target edit",
		async delivery => {
			const target = path.join(cwd, "target.ts");
			const dependency = path.join(cwd, "dependency.ts");
			const bytes = 'import { value } from "./dependency";\n';
			await Bun.write(target, bytes);
			await Bun.write(dependency, "old\n");
			selectServers([
				[
					"test",
					server(async () => {
						expect(await Bun.file(dependency).text()).toBe("new\n");
						return [];
					}),
				],
			]);
			const { session, queued } = sessionFixture();
			const automatic = new DeferredDiagnostics(session).begin(target);
			const oldReport: FileDiagnosticsResult = {
				messages: ["target.ts:1:1 [error] old dependency"],
				summary: "1 error(s)",
				errored: true,
			};
			if (delivery === "queued") automatic.onDeferredDiagnostics(oldReport);
			await Bun.write(dependency, "new\n");
			const explicit = await new LspTool(session).execute("refresh", { action: "diagnostics", file: target });
			expect(explicit.details?.success).toBe(true);
			expect(await Bun.file(target).text()).toBe(bytes);
			if (delivery === "pending") {
				automatic.onDeferredDiagnostics(oldReport);
				expect(queued).toHaveLength(0);
			} else expect(queued[0]?.isStale()).toBe(true);
		},
	);

	test("an explicit deadline does not invalidate a surviving coalesced automatic consumer", async () => {
		const target = path.join(cwd, "coalesced.ts");
		await Bun.write(target, "export const value = 1;\n");
		const release = Promise.withResolvers<Diagnostic[]>();
		const started = Promise.withResolvers<void>();
		const blocker = scheduleBiomeScan({}, "blocker.ts", "blocker", "project", () => {
			started.resolve();
			return release.promise;
		});
		await started.promise;
		const joined = Promise.withResolvers<void>();
		const deadline = new AbortController();
		let attempts = 0;
		const run = async () => {
			attempts++;
			return [finding];
		};
		selectServers([
			[
				"biome",
				server((_path, signal) => {
					const pending = scheduleBiomeScan({}, target, "unchanged", "project", run, signal);
					joined.resolve();
					return pending;
				}),
			],
		]);
		const { session, queued } = sessionFixture();
		const automatic = new DeferredDiagnostics(session).begin(target);
		const auto = scheduleBiomeScan({}, target, "unchanged", "project", run, automatic.signal).then(diagnostics => {
			automatic.onDeferredDiagnostics({
				messages: diagnostics.map(item => item.message),
				summary: "1 error(s)",
				errored: true,
			});
		});
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
		const explicit = new LspTool(session).execute("short-explicit", { action: "diagnostics", file: target });
		try {
			await joined.promise;
			deadline.abort(new DOMException("explicit deadline", "TimeoutError"));
			expect((await explicit).details?.success).toBe(false);
			expect(automatic.signal.aborted).toBe(false);
			expect(attempts).toBe(0);
			release.resolve([]);
			await auto;
			expect(attempts).toBe(1);
			expect(queued[0]?.messages).toEqual([finding.message]);
			expect(queued[0]?.isStale()).toBe(false);
		} finally {
			release.resolve([]);
			deadline.abort(new Error("test cleanup"));
			await Promise.allSettled([blocker, auto, explicit]);
		}
	});
});

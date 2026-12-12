import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { clearLinterClientCache } from "../../src/lsp/clients";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import * as biomeProcess from "../../src/lsp/clients/biome-process";
import { nextBiomeRequest, scheduleBiomeScan } from "../../src/lsp/clients/biome-scheduler";
import * as lspClient from "../../src/lsp/client";
import * as lspConfig from "../../src/lsp/config";
import { DeferredDiagnostics } from "../../src/lsp/deferred-diagnostics";
import { getDiagnosticsForFile } from "../../src/lsp/diagnostics";
import * as lspDiagnostics from "../../src/lsp/diagnostics";
import { getDiagnosticsLedger } from "../../src/lsp/diagnostics-ledger";
import { LspSession } from "../../src/lsp/session";
import { LspTool } from "../../src/lsp/tool";
import type { Diagnostic, DiagnosticSeverity, LinterClient, LspClient, ServerConfig } from "../../src/lsp/types";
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

/** A tool session; `mutationVersions` adds the SDK's per-path mutation counter. */
function sessionFixture({ mutationVersions = false } = {}) {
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
	if (mutationVersions) {
		const versions = new Map<string, number>();
		session.bumpFileMutationVersion = file => {
			const version = (versions.get(file) ?? 0) + 1;
			versions.set(file, version);
			return version;
		};
		session.getFileMutationVersion = file => versions.get(file) ?? 0;
	}
	return { session, queued, changes, disposers };
}

function selectServers(servers: Array<[string, ServerConfig]>): void {
	vi.spyOn(lspConfig, "getConfig").mockReturnValue({ servers: Object.fromEntries(servers) });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue(servers);
	vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
}

const BIOME_KILLED = { incomplete: [{ server: "biome", reason: "killed" }] };

/** A report whose messages name the server that reported each one. */
function attributed(
	reports: Array<[message: string, server: string]>,
	status: Pick<FileDiagnosticsResult, "incomplete" | "unreported"> = {},
): FileDiagnosticsResult {
	const messages = reports.map(([message]) => message);
	return {
		messages,
		messageServers: reports.map(([, server]) => server),
		summary: `${messages.length} diagnostic(s)`,
		errored: messages.some(message => message.includes("[error]")),
		...status,
	};
}

/** An error on 0-based `line` of `target.ts`, and the message the tool and automatic reports format for it. */
function targetError(message: string, line = 0): { diagnostic: Diagnostic; text: string } {
	return {
		diagnostic: { message, severity: 1, range: { start: { line, character: 0 }, end: { line, character: 1 } } },
		text: `target.ts:${line + 1}:1 [error] ${message}`,
	};
}

const BROKEN = targetError("broken import");
const ADDED = targetError("added finding", 1);

/** What an explicit `lsp diagnostics` call of `target.ts` shows the model. */
async function explicitDiagnostics(session: ToolSession): Promise<string> {
	const result = await new LspTool(session).execute("explicit", {
		action: "diagnostics",
		file: path.join(cwd, "target.ts"),
	});
	return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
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
			const aborted = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
			await aborted.promise;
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
		const blocker = scheduleBiomeScan(
			{},
			nextBiomeRequest(),
			`${target}.blocker`,
			"blocker",
			cwd,
			() => release.promise,
		);
		const joined = Promise.withResolvers<void>();
		let requests = 0;
		let attempts = 0;
		// Hold both owned requests pending behind a separate scan so they share
		// one attempt. Replace native execution, not runLinterRequest ownership.
		vi.spyOn(BiomeClient.prototype, "lint").mockImplementation((file, signal) => {
			const pending = scheduleBiomeScan(
				{},
				nextBiomeRequest(),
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

	test("a completed server's reintroduced finding is reported while another server stays incomplete", () => {
		const ledger = getDiagnosticsLedger(sessionFixture().session);
		const existing = "a.ts:1:1 [error] existing";
		ledger.reduce("a.ts", attributed([[existing, "typescript"]]));
		// typescript's report arrived without the finding; only biome left the file unverified.
		ledger.reduce("a.ts", attributed([], BIOME_KILLED));
		const reduced = ledger.reduce("a.ts", attributed([[existing, "typescript"]], BIOME_KILLED));
		expect(reduced.messages).toEqual([existing]);
		expect(reduced.errored).toBe(true);
	});

	test("an incomplete server's earlier finding stays known, with its reason shown, until that server completes", () => {
		const ledger = getDiagnosticsLedger(sessionFixture().session);
		const existing = "a.ts:1:1 [error] existing";
		const unused = "a.ts:3:7 [warning] [biome] This variable is unused. (lint/correctness/noUnusedVariables)";
		const both = attributed([
			[existing, "typescript"],
			[unused, "biome"],
		]);
		ledger.reduce("a.ts", both);
		const incomplete = ledger.reduce("a.ts", attributed([[existing, "typescript"]], BIOME_KILLED));
		expect(incomplete.messages).toEqual([]);
		expect(incomplete.summary).toContain("biome: killed");
		// biome's finding was never shown to have disappeared, so it is not new.
		expect(ledger.reduce("a.ts", both).messages).toEqual([]);
		// A complete biome report without the finding clears it.
		ledger.reduce("a.ts", attributed([[existing, "typescript"]]));
		const reintroduced = ledger.reduce("a.ts", both);
		expect(reintroduced.messages).toEqual([unused]);
		expect(reintroduced.messageServers).toEqual(["biome"]);
	});

	test("a finding of unknown server stays known while any server is unverified", () => {
		const ledger = getDiagnosticsLedger(sessionFixture().session);
		const report: FileDiagnosticsResult = {
			messages: ["a.ts:1:1 [error] existing"],
			summary: "1 error(s)",
			errored: true,
		};
		ledger.reduce("a.ts", report);
		ledger.reduce("a.ts", attributed([], BIOME_KILLED));
		expect(ledger.reduce("a.ts", report).messages).toEqual([]);
	});

	test("names each message's server through deduplication, sorting and the message limit", async () => {
		const at = (message: string, line: number, severity: DiagnosticSeverity): Diagnostic => ({
			message,
			severity,
			range: { start: { line, character: 0 }, end: { line, character: 1 } },
		});
		const hints = Array.from({ length: 60 }, (_, index) => at(`hint ${index}`, 20 + index, 4));
		const result = await getDiagnosticsForFile(path.join(cwd, "a.ts"), cwd, [
			["first", server(async () => [at("shared", 4, 2), at("first only", 9, 1)])],
			["second", server(async () => [at("shared", 4, 2), at("second only", 1, 1), ...hints])],
		]);
		expect(result?.messages.slice(0, 3)).toEqual([
			"a.ts:2:1 [error] second only",
			"a.ts:10:1 [error] first only",
			"a.ts:5:1 [warning] shared",
		]);
		expect(result?.messages).toHaveLength(50);
		expect(result?.messageServers).toEqual([
			"second",
			"first",
			"first",
			...Array.from({ length: 47 }, () => "second"),
		]);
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

	test.each(["pending", "queued"] as const)(
		"a write reintroducing an error after a clean explicit refresh announces it (error report %s)",
		async delivery => {
			const target = path.join(cwd, "target.ts");
			await Bun.write(target, "export const value = 1;\n");
			selectServers([["test", server(async () => [])]]);
			const { session, queued } = sessionFixture();
			const automatic = new DeferredDiagnostics(session);
			automatic.begin(target).onDeferredDiagnostics(attributed([[BROKEN.text, "test"]]));
			// pending: the model saw the error, and the fixing write's report has not arrived yet.
			// queued: the error still waits in the queue, which drops it once the refresh makes it stale.
			const fixing = delivery === "pending" ? automatic.begin(target) : undefined;
			expect(await explicitDiagnostics(session)).toBe("OK");
			fixing?.onDeferredDiagnostics(attributed([]));
			expect(queued).toHaveLength(1);
			if (delivery === "queued") expect(queued[0]?.isStale()).toBe(true);
			automatic.begin(target).onDeferredDiagnostics(attributed([[BROKEN.text, "test"]]));
			expect(queued).toHaveLength(2);
			expect(queued[1]?.messages).toEqual([BROKEN.text]);
			expect(queued[1]?.isStale()).toBe(false);
		},
	);

	test("findings an explicit refresh showed are not announced again by the next write", async () => {
		const target = path.join(cwd, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		selectServers([["test", server(async () => [BROKEN.diagnostic])]]);
		const { session, queued } = sessionFixture();
		expect(await explicitDiagnostics(session)).toContain("broken import");
		new DeferredDiagnostics(session).begin(target).onDeferredDiagnostics(
			attributed([
				[BROKEN.text, "test"],
				[ADDED.text, "test"],
			]),
		);
		expect(queued).toHaveLength(1);
		expect(queued[0]?.messages).toEqual([ADDED.text]);
	});

	test("an explicit refresh records which server reported each finding through sorting", async () => {
		const target = path.join(cwd, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const late = targetError("biome finding", 8);
		const early = targetError("typescript finding");
		// Sorting puts typescript's finding first.
		selectServers([
			["biome", server(async () => [late.diagnostic])],
			["typescript", server(async () => [early.diagnostic])],
		]);
		const { session, queued } = sessionFixture();
		await explicitDiagnostics(session);
		const automatic = new DeferredDiagnostics(session);
		// typescript's report arrived without its finding; biome's attempt failed.
		automatic.begin(target).onDeferredDiagnostics(attributed([], BIOME_KILLED));
		automatic.begin(target).onDeferredDiagnostics(
			attributed([
				[late.text, "biome"],
				[early.text, "typescript"],
			]),
		);
		expect(queued.at(-1)?.messages).toEqual([early.text]);
	});

	test("the later of two overlapping explicit refreshes of an unchanged file sets what a write announces", async () => {
		const target = path.join(cwd, "target.ts");
		await Bun.write(target, "export const value = 1;\n");
		const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const reports = [Promise.withResolvers<Diagnostic[]>(), Promise.withResolvers<Diagnostic[]>()];
		let calls = 0;
		selectServers([
			[
				"test",
				server(() => {
					const call = calls++;
					entered[call]!.resolve();
					return reports[call]!.promise;
				}),
			],
		]);
		const { session, queued } = sessionFixture();
		const automatic = new DeferredDiagnostics(session);
		automatic.begin(target).onDeferredDiagnostics(attributed([[BROKEN.text, "test"]]));
		// Both refreshes start at the same file-mutation version. The second starts once the first's
		// lint is under way, so each lint call belongs to the refresh that made it.
		const first = explicitDiagnostics(session);
		await entered[0]!.promise;
		const second = explicitDiagnostics(session);
		await entered[1]!.promise;
		reports[0]!.resolve([BROKEN.diagnostic]);
		expect(await first).toContain("broken import");
		reports[1]!.resolve([]);
		expect(await second).toBe("OK");
		automatic.begin(target).onDeferredDiagnostics(attributed([[BROKEN.text, "test"]]));
		expect(queued).toHaveLength(2);
		expect(queued[1]?.messages).toEqual([BROKEN.text]);
	});

	test.each(["moved", "failed", "unreported", "indexing"] as const)(
		"an explicit refresh not verified for the current file state leaves the ledger and automatic work alone (%s)",
		async guard => {
			const target = path.join(cwd, "target.ts");
			await Bun.write(target, "export const value = 1;\n");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<Diagnostic[]>();
			const servers: Array<[string, ServerConfig]> = [
				[
					"test",
					server(() => {
						entered.resolve();
						return release.promise;
					}),
				],
			];
			if (guard === "failed") {
				servers.push([
					"biome",
					server(async () => {
						throw new Error("native scan was killed");
					}),
				]);
			} else if (guard !== "moved") {
				servers.push(["lsp", { command: "guard-lsp", fileTypes: [".ts"], rootMarkers: [] }]);
				const client = {
					diagnosticsVersion: 0,
					openFiles: new Map(),
					activeProgressTokens: new Map(
						guard === "indexing" ? [["import", { title: "Importing project", percentage: 45 }]] : [],
					),
				} as unknown as LspClient;
				vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
				vi.spyOn(lspClient, "refreshFile").mockResolvedValue();
				// unreported: no fresh report in time. indexing: a report of what is analyzed so far.
				vi.spyOn(lspDiagnostics, "waitForDiagnostics").mockResolvedValue(
					guard === "indexing" ? [targetError("partial analysis", 2).diagnostic] : undefined,
				);
			}
			selectServers(servers);
			const { session, queued } = sessionFixture();
			const automatic = new DeferredDiagnostics(session);
			automatic.begin(target).onDeferredDiagnostics(attributed([[BROKEN.text, "test"]]));
			let pending = guard === "moved" ? undefined : automatic.begin(target);
			const explicit = explicitDiagnostics(session);
			await entered.promise;
			// moved: a write registers while the explicit request waits.
			pending ??= automatic.begin(target);
			release.resolve([]);
			await explicit;
			expect(pending.signal.aborted).toBe(false);
			pending.onDeferredDiagnostics(
				attributed([
					[BROKEN.text, "test"],
					[ADDED.text, "test"],
				]),
			);
			// The error stays known, so only the new finding is announced, and it is current.
			expect(queued).toHaveLength(2);
			expect(queued[1]?.messages).toEqual([ADDED.text]);
			expect(queued[1]?.isStale()).toBe(false);
		},
	);

	test.each(["before", "during"] as const)(
		"an explicit refresh supersedes automatic work registered before it began, not during it (%s)",
		async registered => {
			const target = path.join(cwd, "concurrent.ts");
			await Bun.write(target, "export const value = 1;\n");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<Diagnostic[]>();
			selectServers([
				[
					"test",
					server(() => {
						entered.resolve();
						return release.promise;
					}),
				],
			]);
			const { session, queued } = sessionFixture({ mutationVersions: true });
			const earlier = registered === "before" ? new DeferredDiagnostics(session).begin(target) : undefined;
			const explicit = new LspTool(session).execute("explicit-refresh", { action: "diagnostics", file: target });
			await entered.promise;
			// "during": a mutation outside the tool batch registers while the explicit request waits.
			const automatic = earlier ?? new DeferredDiagnostics(session).begin(target);
			release.resolve([]);
			expect((await explicit).details?.success).toBe(true);
			automatic.onDeferredDiagnostics({
				messages: ["concurrent.ts:1:1 [error] finding the explicit request never saw"],
				summary: "1 error(s)",
				errored: true,
			});
			if (registered === "before") {
				expect(queued).toHaveLength(0);
			} else {
				expect(queued).toHaveLength(1);
				expect(queued[0]?.isStale()).toBe(false);
			}
		},
	);

	test("an explicit deadline does not invalidate a surviving coalesced automatic consumer", async () => {
		const target = path.join(cwd, "coalesced.ts");
		await Bun.write(target, "export const value = 1;\n");
		const release = Promise.withResolvers<Diagnostic[]>();
		const started = Promise.withResolvers<void>();
		const blocker = scheduleBiomeScan({}, nextBiomeRequest(), "blocker.ts", "blocker", "project", () => {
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
					const pending = scheduleBiomeScan({}, nextBiomeRequest(), target, "unchanged", "project", run, signal);
					joined.resolve();
					return pending;
				}),
			],
		]);
		const { session, queued } = sessionFixture();
		const automatic = new DeferredDiagnostics(session).begin(target);
		const auto = scheduleBiomeScan(
			{},
			nextBiomeRequest(),
			target,
			"unchanged",
			"project",
			run,
			automatic.signal,
		).then(diagnostics => {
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

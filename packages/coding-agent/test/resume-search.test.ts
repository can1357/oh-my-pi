import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Judge, JudgmentRequest, JudgmentResult, NoulAnswer, Questions } from "@oh-my-pi/pi-ai";
import { tokenUsage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionSelectorEntry } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { searchResumeSessions } from "@oh-my-pi/pi-coding-agent/session/resume-search";
import { closeSessionIndex, recordSessionRecap } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { closeTranscriptIndex, syncTranscriptIndex } from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { getConfigRootDir, getSessionsDir, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let root: string;
let bucket: string;
let registry: ModelRegistry;
let settings: Settings;

class FakeJudge implements Judge {
	readonly label = "fake-judge";
	readonly requests: JudgmentRequest[] = [];

	constructor(private readonly answer: (request: JudgmentRequest, key: string) => number | Error) {}

	async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
		this.requests.push(request);
		await Promise.resolve();
		const answers: Record<string, NoulAnswer> = {};
		for (const key in request.questions) {
			const value = this.answer(request, key);
			if (value instanceof Error) throw value;
			answers[key] = { type: "noul", noul: value };
		}
		return {
			api: "typesafe",
			provider: "fake",
			model: "fake-judge",
			answers: answers as JudgmentResult<Q>["answers"],
			usage: tokenUsage(50, 10, 0.001),
		};
	}
}

function jsonlLine(entry: unknown): string {
	return `${JSON.stringify(entry)}\n`;
}

function writeSessionFile(
	filePath: string,
	id: string,
	cwd: string,
	messages: ReadonlyArray<{ role: "user" | "assistant"; text: string }>,
): void {
	const header = jsonlLine({
		type: "session",
		version: 3,
		id,
		timestamp: "2026-11-01T00:00:00.000Z",
		cwd,
	});
	const body = messages
		.map((m, idx) =>
			jsonlLine({
				type: "message",
				id: `m-${idx}`,
				parentId: idx === 0 ? null : `m-${idx - 1}`,
				timestamp: `2026-11-01T00:0${idx}:00.000Z`,
				message: { role: m.role, content: m.text, timestamp: 1_793_491_200_000 + idx * 1000 },
			}),
		)
		.join("");
	fs.writeFileSync(filePath, header + body);
}

function makeEntry(id: string, filePath: string, overrides: Partial<SessionSelectorEntry> = {}): SessionSelectorEntry {
	return {
		path: filePath,
		id,
		cwd: "/repo",
		modified: new Date("2026-11-01T00:00:00.000Z"),
		size: 256,
		firstMessage: "",
		allMessagesText: "",
		...overrides,
	};
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-resume-search-"));
	setAgentDir(path.join(root, "agent"));
	closeTranscriptIndex();
	closeSessionIndex();
	bucket = path.join(getSessionsDir(), "--repo--");
	fs.mkdirSync(bucket, { recursive: true });
	registry = new ModelRegistry(createInMemoryAuthStorage());
	settings = Settings.isolated();
});

afterEach(() => {
	closeTranscriptIndex();
	closeSessionIndex();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(path.join(getConfigRootDir(), "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
	}
	removeSyncWithRetries(root);
});

describe("searchResumeSessions", () => {
	it("runs hybrid two-stage cascade with smol expansion, transcripts.db, and unsynced JSONL fallback", async () => {
		const indexedPath = path.join(bucket, "2026-11-01T00-00-00-000Z_s-indexed.jsonl");
		writeSessionFile(indexedPath, "s-indexed", "/repo", [
			{ role: "user", text: "Let us audit auth middleware." },
			{ role: "assistant", text: "Checking pkce token refresh race condition in oauth flow." },
		]);

		const noisePath = path.join(bucket, "2026-11-01T01-00-00-000Z_s-noise.jsonl");
		writeSessionFile(noisePath, "s-noise", "/repo", [
			{ role: "user", text: "Refactor CSS table alignment." },
			{ role: "assistant", text: "Adjusted padding on header cells." },
		]);

		expect((await syncTranscriptIndex()).outcome).toBe("synced");

		// Written after syncTranscriptIndex so it is NOT in transcripts.db (exercises JSONL fallback in Stage 2).
		const unsyncedPath = path.join(root, "unsynced-session.jsonl");
		writeSessionFile(unsyncedPath, "s-unsynced", "/repo", [
			{ role: "user", text: "Investigate login callback" },
			{ role: "assistant", text: "Found oauth state mismatch during pkce callback verification." },
		]);

		recordSessionRecap("s-indexed", "/repo", "Audited pkce token refresh race");

		const sessions: SessionSelectorEntry[] = [
			makeEntry("s-noise", noisePath, {
				title: "CSS table alignment",
				firstMessage: "Refactor CSS table alignment.",
				modified: new Date("2026-11-02T03:00:00.000Z"),
			}),
			makeEntry("s-indexed", indexedPath, {
				title: "Auth middleware review",
				firstMessage: "Let us audit auth middleware.",
				modified: new Date("2026-11-02T01:00:00.000Z"),
			}),
			makeEntry("s-unsynced", unsyncedPath, {
				title: "Login callback investigation",
				firstMessage: "Investigate login callback",
				modified: new Date("2026-11-02T02:00:00.000Z"),
			}),
		];

		const judge = new FakeJudge((request, key) => {
			const state = request.state as {
				sessions?: Record<string, string>;
				passages?: Record<string, { session: string; text: string }>;
			};
			if (state.sessions) {
				const card = state.sessions[key] ?? "";
				if (card.includes("Auth middleware review")) return 0.6;
				if (card.includes("Login callback investigation")) return 0.5;
				return 0.05;
			}
			const passage = state.passages?.[key];
			if (!passage) return 0;
			if (passage.text.includes("oauth state mismatch")) return 0.95;
			if (passage.text.includes("pkce token refresh race")) return 0.7;
			return 0.1;
		});

		const result = await searchResumeSessions({
			// Deliberately has zero literal overlap with session titles/firstMessages ("sign-in" vs "auth"/"login").
			query: "sign-in failure",
			sessions,
			cwd: "/repo",
			settings,
			registry,
			judge,
			completeSmol: async () => JSON.stringify({ keywords: ["oauth", "pkce"] }),
			threshold: 0.25,
		});

		expect(result.backend).toBe("judge");
		expect(result.timedOut).toBe(false);
		expect(result.expandedKeywords).toEqual(["oauth", "pkce"]);
		// s-noise scored 0.05 < threshold, so excluded; s-unsynced wins via higher blended score:
		// s-unsynced = 0.35*0.5 + 0.65*0.95 = 0.7925; s-indexed = 0.35*0.6 + 0.65*0.7 = 0.665.
		expect(result.hits.map(h => h.id)).toEqual(["s-unsynced", "s-indexed"]);
		expect(result.hits[0]!.score).toBeCloseTo(0.7925, 4);
		expect(result.hits[1]!.score).toBeCloseTo(0.665, 4);
		expect(result.hits[0]!.excerpt).toContain("oauth");
		expect(result.hits[1]!.excerpt).toContain("pkce");
		const stage1State = judge.requests[0]?.state;
		const stage1Sessions =
			stage1State && typeof stage1State === "object" && "sessions" in stage1State
				? (stage1State.sessions as Record<string, unknown>)
				: undefined;
		const stage1Card = String(Object.values(stage1Sessions ?? {})[0] ?? "");
		expect(stage1Card).toMatch(/\d+(m|h|d|w|mo|y) ago|just now/);
		expect(stage1Card).not.toMatch(/\d{4,}y ago/);
	});

	it("falls back to smol-only two-stage rerank when no native judge is configured and drops hallucinated IDs", async () => {
		const f1 = path.join(bucket, "2026-11-01T00-00-00-000Z_s1.jsonl");
		writeSessionFile(f1, "s1", "/repo", [
			{ role: "user", text: "Fix SQLite WAL locking" },
			{ role: "assistant", text: "Added busy_timeout pragma to history.db." },
		]);
		const f2 = path.join(bucket, "2026-11-01T01-00-00-000Z_s2.jsonl");
		writeSessionFile(f2, "s2", "/repo", [{ role: "user", text: "Update docs" }]);
		expect((await syncTranscriptIndex()).outcome).toBe("synced");

		const sessions = [
			makeEntry("s1", f1, { title: "SQLite WAL fix", firstMessage: "Fix SQLite WAL locking" }),
			makeEntry("s2", f2, { title: "Docs update", firstMessage: "Update docs" }),
		];

		let callCount = 0;
		const result = await searchResumeSessions({
			query: "database lock pragma",
			sessions,
			cwd: "/repo",
			settings,
			registry,
			completeSmol: async promptText => {
				callCount++;
				if (callCount === 1) {
					return JSON.stringify({ keywords: ["busy_timeout", "sqlite"] });
				}
				if (promptText.includes("Mode: cards")) {
					return JSON.stringify({
						results: [
							{ id: "s000", score: 0.8, reason: "SQLite WAL title" },
							{ id: "s999", score: 0.99, reason: "hallucinated id" },
						],
					});
				}
				return JSON.stringify({
					results: [
						{ id: "s000", score: 0.9, reason: "busy_timeout pragma applied" },
						{ id: "bogus", score: 1.0, reason: "hallucinated id" },
					],
				});
			},
		});

		expect(result.backend).toBe("smol");
		expect(result.hits).toHaveLength(1);
		expect(result.hits[0]!.id).toBe("s1");
		expect(result.hits[0]!.score).toBeCloseTo(0.35 * 0.8 + 0.65 * 0.9, 4);
		expect(result.hits[0]!.reason).toBe("busy_timeout pragma applied");
		expect(result.hits[0]!.excerpt).toContain("busy_timeout");
	});

	it("falls back to smol when all Stage 1 judge requests fail, and reports unavailable when neither exists", async () => {
		const f1 = path.join(bucket, "2026-11-01T00-00-00-000Z_s1.jsonl");
		writeSessionFile(f1, "s1", "/repo", [{ role: "user", text: "Memory leak in worker" }]);
		expect((await syncTranscriptIndex()).outcome).toBe("synced");

		const sessions = [makeEntry("s1", f1, { title: "Worker leak", firstMessage: "Memory leak in worker" })];

		const failingJudge = new FakeJudge(() => new Error("gateway 503"));
		const fallbackResult = await searchResumeSessions({
			query: "worker memory leak",
			sessions,
			cwd: "/repo",
			settings,
			registry,
			judge: failingJudge,
			completeSmol: async promptText => {
				if (promptText.includes("Mode: cards")) {
					return JSON.stringify({ results: [{ id: "s000", score: 0.7, reason: "worker leak card" }] });
				}
				if (promptText.includes("Mode: passages")) {
					return JSON.stringify({ results: [{ id: "s000", score: 0.85, reason: "worker memory leak verified" }] });
				}
				return JSON.stringify({ keywords: ["worker"] });
			},
		});

		expect(fallbackResult.backend).toBe("smol");
		expect(fallbackResult.hits).toHaveLength(1);
		expect(fallbackResult.hits[0]!.backend).toBe("smol");

		const unavailable = await searchResumeSessions({
			query: "worker memory leak",
			sessions,
			cwd: "/repo",
			settings,
			registry,
		});
		expect(unavailable.backend).toBe("unavailable");
		expect(unavailable.hits).toEqual([]);
		expect(unavailable.notice).toContain("requires a configured judge or smol model");
	});

	it("degrades to Stage 1 hits on deadline timeout and rejects on caller signal abort", async () => {
		const f1 = path.join(bucket, "2026-11-01T00-00-00-000Z_s1.jsonl");
		writeSessionFile(f1, "s1", "/repo", [{ role: "user", text: "Timeout handling" }]);
		expect((await syncTranscriptIndex()).outcome).toBe("synced");

		const sessions = [makeEntry("s1", f1, { title: "Timeout handling", firstMessage: "Timeout handling" })];

		const slowStage2Judge: Judge = {
			label: "slow-stage2",
			async judge<Q extends Questions>(
				request: JudgmentRequest<Q>,
				options?: { signal?: AbortSignal },
			): Promise<JudgmentResult<Q>> {
				const state = request.state as { sessions?: Record<string, string> };
				if (state.sessions) {
					return {
						api: "typesafe",
						provider: "fake",
						model: "fake",
						answers: { s000: { type: "noul", noul: 0.85 } } as unknown as JudgmentResult<Q>["answers"],
						usage: tokenUsage(10, 5, 0),
					};
				}
				// Stage 2 hangs until deadline fires.
				const { promise, reject } = Promise.withResolvers<never>();
				options?.signal?.addEventListener("abort", () => reject(new DOMException("Timed out", "TimeoutError")));
				return await promise;
			},
		};

		const timedOutResult = await searchResumeSessions({
			query: "timeout",
			sessions,
			cwd: "/repo",
			settings,
			registry,
			judge: slowStage2Judge,
			timeoutMs: 120,
		});

		expect(timedOutResult.timedOut).toBe(true);
		expect(timedOutResult.hits).toHaveLength(1);
		expect(timedOutResult.hits[0]!.score).toBe(0.85);

		const controller = new AbortController();
		controller.abort(new DOMException("User cancelled", "AbortError"));
		await expect(
			searchResumeSessions({
				query: "timeout",
				sessions,
				cwd: "/repo",
				settings,
				registry,
				judge: slowStage2Judge,
				signal: controller.signal,
			}),
		).rejects.toThrow();
	});

	it("handles more than 1000 sessions in scope without hitting SQLite bind-variable limits", async () => {
		const f0 = path.join(bucket, "2026-11-01T00-00-00-000Z_s-0.jsonl");
		writeSessionFile(f0, "s-0", "/repo", [{ role: "user", text: "Needle in haystack" }]);
		expect((await syncTranscriptIndex()).outcome).toBe("synced");

		const sessions: SessionSelectorEntry[] = Array.from({ length: 1100 }, (_, i) =>
			makeEntry(`s-${i}`, i === 0 ? f0 : path.join(root, `s-${i}.jsonl`), {
				title: i === 0 ? "Needle session" : `Filler ${i}`,
				firstMessage: i === 0 ? "Needle in haystack" : `Filler ${i}`,
				modified: new Date(1700000000000 + i * 1000),
			}),
		);

		const judge = new FakeJudge((request, key) => {
			const state = request.state as {
				sessions?: Record<string, string>;
				passages?: Record<string, { session: string; text: string }>;
			};
			if (state.sessions) {
				return state.sessions[key]?.includes("Needle session") ? 0.9 : 0.05;
			}
			return state.passages?.[key]?.text.includes("Needle") ? 0.9 : 0.1;
		});

		const result = await searchResumeSessions({
			query: "needle",
			sessions,
			cwd: "/repo",
			settings,
			registry,
			judge,
		});

		expect(result.backend).toBe("judge");
		expect(result.hits[0]?.id).toBe("s-0");
	});

	it("excludes Stage 1 survivors omitted from Stage 2 smol response", async () => {
		const rejectedPath = path.join(root, "s-rejected.jsonl");
		writeSessionFile(rejectedPath, "s-rejected", "/repo", [
			{ role: "user", text: "OAuth gateway config" },
			{ role: "assistant", text: "Updated OAuth gateway routes." },
		]);
		const verifiedPath = path.join(root, "s-verified.jsonl");
		writeSessionFile(verifiedPath, "s-verified", "/repo", [
			{ role: "user", text: "OAuth PKCE callback race" },
			{ role: "assistant", text: "Fixed PKCE token refresh race." },
		]);

		const sessions: SessionSelectorEntry[] = [
			makeEntry("s-rejected", rejectedPath, {
				title: "OAuth gateway",
				firstMessage: "OAuth gateway config",
				modified: new Date("2026-11-02T02:00:00.000Z"),
			}),
			makeEntry("s-verified", verifiedPath, {
				title: "OAuth PKCE callback",
				firstMessage: "OAuth PKCE callback race",
				modified: new Date("2026-11-02T01:00:00.000Z"),
			}),
		];

		const result = await searchResumeSessions({
			query: "oauth pkce",
			sessions,
			cwd: "/repo",
			settings,
			registry,
			completeSmol: async promptText => {
				if (!promptText.includes("s000")) {
					return JSON.stringify(["oauth", "pkce"]);
				}
				if (!promptText.includes("passage 1:")) {
					return JSON.stringify([
						{ id: "s000", score: 0.95, reason: "Card match" },
						{ id: "s001", score: 0.5, reason: "Card match" },
					]);
				}
				return JSON.stringify([{ id: "s001", score: 0.8, reason: "Passage match" }]);
			},
		});

		expect(result.backend).toBe("smol");
		expect(result.hits.map(hit => hit.id)).toEqual(["s-verified"]);
	});
});

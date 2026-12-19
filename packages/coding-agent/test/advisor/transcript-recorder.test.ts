/**
 * Contracts: AdvisorTranscriptRecorder persists the advisor agent's turns to a
 * subagent-style JSONL (`<session>/__advisor.jsonl`) so the advisor model's usage
 * is attributed in stats and its transcript shows in the Agent Hub.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	ADVISOR_TRANSCRIPT_FILENAME,
	AdvisorTranscriptRecorder,
	advisorTranscriptFilename,
	loadAdvisorTranscriptCosts,
} from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

interface AdvisorEntry {
	type?: string;
	id?: unknown;
	message?: { role?: string; model?: string; usage?: { input?: number }; synthetic?: boolean; attribution?: string };
}

let dir: string;
let sessionFile: string;
let transcript: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "advisor-recorder-"));
	sessionFile = path.join(dir, "sess.jsonl");
	transcript = path.join(dir, "sess", ADVISOR_TRANSCRIPT_FILENAME);
});

afterEach(() => removeWithRetries(dir));

const recorder = (filename?: string) =>
	new AdvisorTranscriptRecorder(
		() => sessionFile,
		() => dir,
		filename,
	);

/** Message entries (skipping the session header) of an advisor JSONL. */
async function readMessages(file = transcript): Promise<AdvisorEntry[]> {
	const entries: AdvisorEntry[] = (await Bun.file(file).text())
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	return entries.filter(entry => entry.type === "message");
}

const countRole = async (role: string) => (await readMessages()).filter(m => m.message?.role === role).length;

function assistantMessage(text: string, inputTokens: number, cost = 0, provider = "anthropic"): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider,
		model: "test-advisor-model",
		usage: {
			input: inputTokens,
			output: 3,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: inputTokens + 3,
			cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp: 1,
	} as AgentMessage;
}

const textMessage = (role: string, text: string, timestamp = 1) =>
	({ role, content: [{ type: "text", text }], timestamp }) as unknown as AgentMessage;
const DELTA = "### Session update";

describe("AdvisorTranscriptRecorder", () => {
	it("persists assistant usage and synthetic agent-attributed user deltas, skipping other kinds", async () => {
		const r = recorder();
		r.record(textMessage("user", DELTA));
		r.record(textMessage("developer", "noise"));
		r.record(assistantMessage("reviewing", 42));
		await r.close();

		const [user, assistant] = await readMessages();
		expect(user.message).toMatchObject({ role: "user", synthetic: true, attribution: "agent" });
		expect(assistant.message).toMatchObject({ role: "assistant", model: "test-advisor-model", usage: { input: 42 } });
		// Stats keys on a non-empty entry id.
		expect(assistant.id).toEqual(expect.stringMatching(/.+/));
		expect(await readMessages()).toHaveLength(2);
	});

	it("persists a billed request the advisor made on its own", async () => {
		const r = recorder();
		// The advisor's overflow compaction bypasses the advisor `Agent`, so
		// its spend arrives here instead of as a message.
		r.recordUsage({
			purpose: "compaction:summary",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-advisor-model",
			usage: {
				input: 80,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 100,
				cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
			},
			stopReason: "stop",
		}, sessionFile);
		await r.close();

		const entries = (await Bun.file(transcript).text())
			.trim()
			.split("\n")
			.map(
				line =>
					JSON.parse(line) as {
						type?: string;
						purpose?: string;
						usage?: { totalTokens?: number; cost?: { total?: number } };
					},
			);
		const usage = entries.find(entry => entry.type === "model_usage");
		expect(usage).toBeDefined();
		expect(usage?.purpose).toBe("compaction:summary");
		expect(usage?.usage?.totalTokens).toBe(100);
		expect(usage?.usage?.cost?.total).toBe(3);
	});

	it("routes later turns to the new session file after a switch", async () => {
		sessionFile = path.join(dir, "first.jsonl");
		const r = recorder();
		r.record(assistantMessage("before switch", 1));
		sessionFile = path.join(dir, "second.jsonl");
		r.record(assistantMessage("after switch", 2));
		await r.close();

		for (const [name, input] of [
			["first", 1],
			["second", 2],
		] as const) {
			const entries = await readMessages(path.join(dir, name, ADVISOR_TRANSCRIPT_FILENAME));
			expect(entries.map(m => m.message?.usage?.input)).toEqual([input]);
		}
	});

	it("skips a retried batch but keeps every billed assistant turn (#9553)", async () => {
		const r = recorder();
		for (let attempt = 0; attempt < 5; attempt++) {
			r.beginTurn();
			r.record(textMessage("user", DELTA, attempt + 1));
			r.record(assistantMessage(`attempt ${attempt}`, 1, 0.1));
		}
		r.commitTurn();
		await r.close();

		expect(await countRole("user")).toBe(1);
		expect(await countRole("assistant")).toBe(5);
		expect((await loadAdvisorTranscriptCosts(sessionFile)).get("")).toBeCloseTo(0.5, 8);
	});

	it.each([
		[
			"across distinct committed turns",
			[
				["delta", "commit"],
				["delta", "commit"],
				["delta", "commit"],
			],
			3,
		],
		[
			"after the prior batch is abandoned",
			[
				["delta", "abandon"],
				["delta", "commit"],
			],
			2,
		],
		// Byte-identical tool output renders identical chunks at distinct positions, not a replay.
		["delivered twice within one turn", [["delta", "delta", "commit"]], 2],
	])("keeps identical deltas %s", async (_label, turns, users) => {
		const r = recorder();
		for (const turn of turns) {
			r.beginTurn();
			for (const step of turn) {
				if (step === "delta") r.record(textMessage("user", DELTA));
				else if (step === "commit") r.commitTurn();
				else r.abandonTurn();
			}
		}
		await r.close();
		expect(await countRole("user")).toBe(users);
	});

	it("holds post-snapshot records behind a byte boundary", async () => {
		const r = recorder();
		r.record(assistantMessage("before", 1, 0.25));
		const gate = Promise.withResolvers<void>();
		const ready = r.blockWritesUntil(gate.promise);
		r.record(assistantMessage("after", 1, 0.5));
		await ready;
		expect(await countRole("assistant")).toBe(1);

		gate.resolve();
		await r.close();
		expect(await countRole("assistant")).toBe(2);
	});

	it("loads cumulative costs by advisor slug and attributes only providers that billed", async () => {
		const primary = recorder();
		const security = recorder(advisorTranscriptFilename("security"));
		primary.record(assistantMessage("primary", 1, 0.25, "openai"));
		primary.record(assistantMessage("failed subscription fallback", 1, 0, "anthropic"));
		security.record(assistantMessage("first", 1, 0.25));
		security.record(assistantMessage("second", 1, 0.5));
		await Promise.all([primary.close(), security.close()]);

		const providersBySlug = new Map<string, Set<string>>();
		expect(Object.fromEntries(await loadAdvisorTranscriptCosts(sessionFile, { providersBySlug }))).toEqual({
			"": 0.25,
			security: 0.75,
		});
		expect([...(providersBySlug.get("") ?? [])]).toEqual(["openai"]);
	});

	it("yields before snapshotting and excludes entries appended after the snapshot", async () => {
		const r = recorder();
		r.record(assistantMessage("persisted before snapshot", 1, 0.25));
		await r.close();

		let snapshotTaken = false;
		const appended = Promise.withResolvers<void>();
		const costs = loadAdvisorTranscriptCosts(sessionFile, {
			onSnapshot: () => {
				snapshotTaken = true;
				const entry = JSON.stringify({ type: "message", message: assistantMessage("billed after", 1, 0.5) });
				void fs.appendFile(transcript, `${entry}\n`).then(appended.resolve, appended.reject);
			},
		});
		expect(snapshotTaken).toBe(false);
		await appended.promise;
		expect((await costs).get("")).toBeCloseTo(0.25, 8);
		expect((await loadAdvisorTranscriptCosts(sessionFile)).get("")).toBeCloseTo(0.75, 8);
	});

	it("keeps valid costs when persisted entries are malformed", async () => {
		const r = recorder();
		r.record(assistantMessage("valid", 1, 0.25));
		await r.close();
		const lines = (await fs.readFile(transcript, "utf8")).trimEnd().split("\n");
		lines.splice(
			-1,
			0,
			JSON.stringify({ type: "message", message: { role: "assistant" } }),
			"{ this is not valid json",
			JSON.stringify({ type: "message" }),
			"null",
		);
		await fs.writeFile(transcript, `${lines.join("\n")}\n`);
		expect((await loadAdvisorTranscriptCosts(sessionFile)).get("")).toBe(0.25);
	});
});

/**
 * Contract: `/dump all` writes a zip holding the main `/dump` transcript and one separate `subagents/<path>.md`
 * per persisted subagent (nested paths kept, empty transcripts skipped) instead of concatenating them.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { readArchiveEntries } from "@oh-my-pi/pi-utils/ar";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../../ai/test/helpers/deep-nesting";
import { assistantMessage, useSessionHarness, userMessage } from "../helpers/agent-session-8";

/** A subagent session file: header, plus a model change and user message when `userText` is given. */
function subagentJsonl(id: string, userText: string | null): string {
	const timestamp = "2026-10-01T00:00:00.000Z";
	const records: object[] = [{ type: "session", version: 3, id, timestamp, cwd: "/tmp" }];
	if (userText !== null) {
		const message = { role: "user", content: userText, timestamp: 2 };
		records.push(
			{ type: "model_change", id: `${id}-m`, parentId: null, timestamp, model: "anthropic/claude-x" },
			{ type: "message", id: `${id}-u`, parentId: `${id}-m`, timestamp, message },
		);
	}
	return `${records.map(record => JSON.stringify(record)).join("\n")}\n`;
}

describe("AgentSession.dumpSessionArchiveToTmpDir", () => {
	const harness = useSessionHarness();
	const createSession = (prompt?: string, sessionManager = SessionManager.create(harness.cwd, harness.cwd)) =>
		harness.create({ messages: prompt ? [userMessage(prompt)] : [], sessionManager }).session;

	/** Writes `content` as the persisted subagent `<name>.jsonl` of `main`; returns its path. */
	async function writeSubagent(main: AgentSession, name: string, content: string): Promise<string> {
		const file = path.join(main.sessionManager.getSessionFile()!.slice(0, -".jsonl".length), `${name}.jsonl`);
		await Bun.write(file, content);
		return file;
	}

	async function dump<T extends { path: string }>(archive: T | undefined) {
		if (!archive) throw new Error("Expected an archive");
		const entries = await readArchiveEntries({ bytes: await Bun.file(archive.path).bytes(), format: "zip" });
		await fs.rm(archive.path, { force: true });
		return { archive, text: (name: string) => new TextDecoder().decode(entries.get(name)) };
	}

	afterEach(() => AgentRegistry.resetGlobalForTests());

	it("archives the main dump and each subagent as its own file, with live subagents' unpersisted state", async () => {
		const session = createSession("main prompt");
		await writeSubagent(session, "Scout/Helper", subagentJsonl("helper", "helper task"));
		await writeSubagent(session, "Idle", subagentJsonl("idle", null)); // empty transcript: skipped
		const startedAt = Date.now() - 90_000;
		const scout = createSession("scout task");
		const thinking = { type: "thinking", thinking: "Mentally compiling block.rs" } as const;
		scout.agent.state.streamMessage = assistantMessage([thinking], { timestamp: startedAt });
		const worker = createSession("worker task");
		const call = { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "cargo build" } } as const;
		worker.agent.state.messages.push(assistantMessage([call], { stopReason: "toolUse", timestamp: startedAt }));
		worker.agent.state.pendingToolCalls.add("call-1");
		const subagents: Record<string, AgentSession> = { Scout: scout, Worker: worker };
		for (const id in subagents) {
			const sessionFile = await writeSubagent(session, id, subagentJsonl(id, `${id} task`));
			subagents[id].agent.state.isStreaming = true;
			AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: subagents[id], sessionFile });
		}

		const { archive, text } = await dump(await session.dumpSessionArchiveToTmpDir());
		for (const id in subagents) subagents[id].agent.state.isStreaming = false;
		const files = ["session.md", "llm-request.json", "subagents/Scout.md", "subagents/Scout/Helper.md"];
		expect(archive.files).toEqual([...files, "subagents/Worker.md"]);
		expect(archive.subagentCount).toBe(3);
		expect(text("session.md")).toContain("main prompt");
		expect(text("session.md")).not.toContain("Scout task");
		expect(JSON.parse(text("llm-request.json")).messages).toHaveLength(1);
		expect(text("subagents/Scout/Helper.md")).toContain("helper task");
		const scoutText = text("subagents/Scout.md");
		expect(scoutText).toStartWith("# Subagent: Scout\n\nModel: anthropic/claude-x\n");
		expect(scoutText).not.toContain("helper task");
		expect(scoutText).toContain("Scout task");
		expect(scoutText).toContain("Live: running, request in flight");
		expect(scoutText).toContain(
			`## Assistant (in flight, not persisted) · started ${new Date(startedAt).toISOString()}`,
		);
		expect(scoutText).toContain("Mentally compiling block.rs");
		const workerText = text("subagents/Worker.md");
		expect(workerText).toContain("Pending tool calls: bash (call-1)");
		// A running tool is not a stalled model request, even though the agent turn is busy.
		expect(workerText).toContain("Live: running, running tools");
		expect(workerText).not.toContain("in flight");
	});

	it("writes anonymized JSONL for the session and each readable subagent, mapping agent ids consistently", async () => {
		// A truncated trailing record still loads; every skipped record must be reported, main session included.
		const mainFile = path.join(harness.cwd, "corrupt.jsonl");
		await Bun.write(mainFile, `${subagentJsonl("main", "hello")}{"type":"message","id":"broken`);
		const session = createSession("x", await SessionManager.open(mainFile, harness.cwd));
		await writeSubagent(session, "Scout", subagentJsonl("scout", "scout task"));
		const truncatedHelper = `${subagentJsonl("helper", "helper task")}{"type":"message","id":"helper-x`;
		await writeSubagent(session, "Scout/Helper", truncatedHelper);
		// Unreadable headers are reported, not dropped silently; records without a header count too.
		await writeSubagent(session, "Broken", `{"type":"session","version":3,"id":"bro`);
		await writeSubagent(session, "Headless", subagentJsonl("headless", "headless task").replace(/^.*\n/, ""));

		const { archive, text } = await dump(await session.dumpAnonymizedArchiveToTmpDir());
		expect(archive.anonymized).toBe(true);
		const segFile = expect.stringMatching(/^subagents\/seg\d+\.jsonl$/);
		expect(archive.unreadable).toEqual([segFile, segFile]);
		expect(archive.subagentCount).toBe(2);
		const [, scout, helper] = archive.files;
		expect(archive.files.slice(0, 2)).toEqual(["session.jsonl", segFile]);
		expect(helper).toMatch(new RegExp(`^${scout.slice(0, -".jsonl".length)}/seg\\d+\\.jsonl$`));
		expect(archive.malformed).toEqual([
			["session.jsonl", 1],
			[helper, 1],
		]);
		expect(Bun.JSONL.parse(text(scout))).toMatchObject([
			{ type: "session" },
			{ type: "model_change", model: "anthropic/claude-x" },
			{ type: "message", message: { content: expect.stringMatching(/^\[redacted #\d+: 10 chars, 1 line\]$/) } },
		]);
		const bodies = archive.files.map(text).join("\n");
		for (const secret of ["scout task", "helper task", "Scout", "Helper"]) expect(bodies).not.toContain(secret);
	});

	it("returns undefined when the main session has no messages", async () => {
		expect(await createSession().dumpSessionArchiveToTmpDir()).toBeUndefined();
	});

	// A tool call's arguments are any JSON and a transcript line holds them as deep as `JSON.parse` reads.
	it("writes the LLM request JSON of a conversation whose tool call's arguments nest 50,000 levels", async () => {
		const session = createSession();
		session.agent.replaceMessages([
			{ role: "user", content: "main prompt", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "inspect", arguments: nestedChain({ leaf: "bottom" }) }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
			},
		]);

		const file = await session.dumpLlmRequestToTmpDir();
		if (!file) throw new Error("Expected a request file");
		const request = JSON.parse(await Bun.file(file).text());
		await fs.rm(file, { force: true });
		expect(nestingOf(request.messages[1].content[0].arguments)).toEqual({
			levels: DEEP_LEVELS,
			bottom: { leaf: "bottom" },
		});
	}, 30_000);
});

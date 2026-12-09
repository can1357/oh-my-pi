import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { wordQuery } from "@oh-my-pi/pi-coding-agent/session/search-query";
import {
	closeTranscriptIndex,
	indexedMessageCounts,
	isTranscriptIndexFresh,
	syncTranscriptIndex,
	transcriptMatchedMessages,
	transcriptMatchesByPaths,
	transcriptSessionIds,
	transcriptSessionMessages,
	transcriptSessionPaths,
} from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { getConfigRootDir, getSessionsDir, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let root: string;
let bucket: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-transcripts-"));
	setAgentDir(path.join(root, "agent"));
	closeTranscriptIndex();
	bucket = path.join(getSessionsDir(), "--proj--");
	fs.mkdirSync(bucket, { recursive: true });
});

afterEach(() => {
	closeTranscriptIndex();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(path.join(getConfigRootDir(), "agent"));
		delete process.env.PI_CODING_AGENT_DIR;
	}
	removeSyncWithRetries(root);
});

function line(entry: unknown): string {
	return `${JSON.stringify(entry)}\n`;
}

function header(id: string): string {
	return line({ type: "session", version: 3, id, timestamp: "2024-01-01T00:00:00.000Z", cwd: "/proj" });
}

function message(role: string, content: unknown): Record<string, unknown> {
	return {
		type: "message",
		id: crypto.randomUUID().slice(0, 8),
		parentId: null,
		timestamp: "2024-01-01T00:00:01.000Z",
		message: { role, content, timestamp: 1 },
	};
}

function sessionsMatching(query: string): string[] {
	const words = wordQuery(query);
	if (!words) throw new Error(`no words in ${query}`);
	return [...transcriptSessionIds(words, undefined)].sort();
}

it("indexes user and assistant text as session files grow, shrink, and vanish", async () => {
	const file = path.join(bucket, "2024-01-01T00-00-00-000Z_s1.jsonl");
	fs.writeFileSync(
		file,
		header("s1") +
			line(message("user", "deploy the widget")) +
			line(
				message("assistant", [
					{ type: "thinking", thinking: "hidden musing" },
					{ type: "text", text: "widget deployed" },
				]),
			) +
			line(message("toolResult", [{ type: "text", text: "tool noise" }])),
	);
	// Python-style spaced JSON is still a session.
	fs.writeFileSync(
		path.join(bucket, "2024-01-02T00-00-00-000Z_s2.jsonl"),
		'{"type": "session", "id": "s2", "cwd": "/proj"}\n{"type": "message", "message": {"role": "user", "content": "spaced widget"}}\n',
	);
	expect(isTranscriptIndexFresh(60_000)).toBe(false);
	expect((await syncTranscriptIndex()).outcome).toBe("synced");
	expect(isTranscriptIndexFresh(60_000)).toBe(true);
	expect(sessionsMatching("widget")).toEqual(["s1", "s2"]);
	expect(sessionsMatching("musing")).toEqual([]);
	expect(sessionsMatching("noise")).toEqual([]);
	// Message records count every role, tool results included, while the index is current for the file.
	const records = () => indexedMessageCounts([{ path: file, size: fs.statSync(file).size }]).get(file);
	expect(records()).toBe(3);

	// Appended lines index on the next sync; an unterminated last line waits for its newline.
	fs.appendFileSync(
		file,
		line(message("user", "rotate the keys")) +
			JSON.stringify(message("assistant", [{ type: "text", text: "gizmo" }])),
	);
	await syncTranscriptIndex();
	expect(sessionsMatching("rotate keys")).toEqual(["s1"]);
	expect(sessionsMatching("gizmo")).toEqual([]);
	expect(records()).toBeUndefined();
	fs.appendFileSync(file, "\n");
	await syncTranscriptIndex();
	expect(sessionsMatching("gizmo")).toEqual(["s1"]);
	expect(records()).toBe(5);

	// A shorter rewrite replaces everything indexed from the old content.
	fs.writeFileSync(file, header("s1") + line(message("user", "fresh start")));
	await syncTranscriptIndex();
	expect(sessionsMatching("deploy")).toEqual([]);
	expect(sessionsMatching("fresh")).toEqual(["s1"]);

	fs.rmSync(file);
	await syncTranscriptIndex();
	expect(sessionsMatching("fresh")).toEqual([]);
	expect(sessionsMatching("widget")).toEqual(["s2"]);
});

it("retrieves bounded head and tail messages per path across many paths", async () => {
	const file = path.join(bucket, "2024-01-03T00-00-00-000Z_s-long.jsonl");
	const messages = Array.from({ length: 10 }, (_, idx) =>
		line(message(idx % 2 === 0 ? "user" : "assistant", `msg-${idx}`)),
	).join("");
	fs.writeFileSync(file, header("s-long") + messages);
	expect((await syncTranscriptIndex()).outcome).toBe("synced");

	expect(transcriptSessionMessages([], 4).size).toBe(0);
	expect(transcriptSessionMessages([file], 0).size).toBe(0);

	const bounded = transcriptSessionMessages([file], 4);
	expect(bounded.get(file)?.map(entry => entry.text)).toEqual(["msg-0", "msg-1", "msg-8", "msg-9"]);
	expect(bounded.get(file)?.every(entry => entry.path === file && typeof entry.id === "number")).toBe(true);

	// More than SQLite's bind-variable limit (999) succeeds via json_each.
	const manyPaths = [file, ...Array.from({ length: 1200 }, (_, i) => path.join(bucket, `missing-${i}.jsonl`))];
	const manyResult = transcriptSessionMessages(manyPaths, 5);
	expect(manyResult.get(file)?.map(entry => entry.text)).toEqual(["msg-0", "msg-1", "msg-2", "msg-8", "msg-9"]);
});

it("retrieves mid-transcript FTS matches outside the head/tail window", async () => {
	const file = path.join(bucket, "2024-01-04T00-00-00-000Z_s-mid.jsonl");
	const messages = Array.from({ length: 50 }, (_, idx) =>
		line(
			message(
				idx % 2 === 0 ? "user" : "assistant",
				idx === 25 ? "Found mid-transcript zephyrus-needle-99 here" : `filler-message-${idx}`,
			),
		),
	).join("");
	fs.writeFileSync(file, header("s-mid") + messages);
	expect((await syncTranscriptIndex()).outcome).toBe("synced");

	const headTail = transcriptSessionMessages([file], 40);
	expect(headTail.get(file)?.some(entry => entry.text.includes("zephyrus-needle-99"))).toBe(false);

	const wq = wordQuery("zephyrus-needle-99");
	expect(wq).toBeDefined();
	const matched = transcriptMatchedMessages([wq!], [file], 12);
	expect(matched.get(file)?.map(entry => entry.text)).toEqual(["Found mid-transcript zephyrus-needle-99 here"]);
});

it("scopes path discovery and excerpt retrieval by file path even when session_id is shared", async () => {
	const inScope = path.join(bucket, "2024-01-05T00-00-00-000Z_shared.jsonl");
	const outOfScope = path.join(getSessionsDir(), "--other-proj--", "2024-01-05T00-00-00-000Z_shared.jsonl");
	fs.mkdirSync(path.dirname(outOfScope), { recursive: true });
	fs.writeFileSync(inScope, header("shared-id") + line(message("user", "regular in-scope discussion")));
	fs.writeFileSync(outOfScope, header("shared-id") + line(message("user", "secret-leaked-needle in other file")));
	expect((await syncTranscriptIndex()).outcome).toBe("synced");

	const wq = wordQuery("secret-leaked-needle")!;
	expect([...transcriptSessionPaths(wq, [inScope])]).toEqual([]);
	expect(transcriptMatchesByPaths(wq, [inScope], 2).size).toBe(0);
	expect([...transcriptSessionPaths(wq, [inScope, outOfScope])]).toEqual([outOfScope]);
	const byPath = transcriptMatchesByPaths(wq, [inScope, outOfScope], 2);
	expect(byPath.get(inScope)).toBeUndefined();
	expect(byPath.get(outOfScope)?.[0]).toContain("secret-leaked-needle");
});

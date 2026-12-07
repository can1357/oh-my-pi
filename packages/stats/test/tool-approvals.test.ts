import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, initDb } from "@oh-my-pi/omp-stats/db";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-tool-approvals-");

interface ToolApprovalRow {
	session_file: string;
	tool_call_id: string;
	parent_tool_call_id: string | null;
	folder: string;
	tool_name: string;
	approval_mode: string | null;
	requested_at: number | null;
	request_reason: string | null;
	approved: number | null;
	resolved_at: number | null;
	resolve_reason: string | null;
}

const header = (id: string, timestamp: string) => ({
	type: "session",
	version: 1,
	id,
	timestamp,
	cwd: "/tmp/tool-approvals",
});
const custom = (id: string, timestamp: string, customType: string, data: unknown) => ({
	type: "custom",
	id,
	timestamp,
	customType,
	data,
});
/** A `write`-mode approval request for a `bash` call. */
const requested = (
	id: string,
	toolCallId: string,
	at: string,
	extra: { parentToolCallId?: string; reason?: string } = {},
) =>
	custom(id, at, "tool_approval_requested", {
		toolCallId,
		...extra,
		toolName: "bash",
		approvalMode: "write",
		requestedAt: at,
	});
const resolved = (id: string, toolCallId: string, at: string, approved: boolean, reason?: string) =>
	custom(id, at, "tool_approval_resolved", { toolCallId, toolName: "bash", approved, reason, resolvedAt: at });

async function writeSession(filename: string, entries: unknown[]): Promise<string> {
	const filePath = path.join(getSessionsDir(), "--tmp--tool-approvals", filename);
	await Bun.write(filePath, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	return filePath;
}

async function approvals(toolCallId?: string): Promise<ToolApprovalRow[]> {
	const db = await initDb();
	return toolCallId
		? db.query<ToolApprovalRow, [string]>("SELECT * FROM tool_approvals WHERE tool_call_id = ?").all(toolCallId)
		: db.query<ToolApprovalRow, []>("SELECT * FROM tool_approvals ORDER BY tool_call_id").all();
}

/** The full stored row of a `bash` approval in write mode, with `fields` set. */
const row = (session_file: string, tool_call_id: string, fields: Partial<ToolApprovalRow>): ToolApprovalRow => ({
	session_file,
	tool_call_id,
	parent_tool_call_id: null,
	folder: "/tmp/tool-approvals",
	tool_name: "bash",
	approval_mode: "write",
	requested_at: null,
	request_reason: null,
	approved: null,
	resolved_at: null,
	resolve_reason: null,
	...fields,
});

describe("tool_approvals indexing", () => {
	it("indexes requested and resolved approval records including eval parentToolCallId", async () => {
		const [req1, res1] = ["2026-11-23T10:00:00.000Z", "2026-11-23T10:00:03.500Z"];
		const [req2, res2] = ["2026-11-23T10:01:00.000Z", "2026-11-23T10:01:02.000Z"];
		const sessionFile = await writeSession("s1.jsonl", [
			header("s1", req1),
			requested("e1", "call_bash_1", req1, { reason: "unmatched command" }),
			resolved("e2", "call_bash_1", res1, true),
			requested("e3", "call_nested_1", req2, { parentToolCallId: "call_eval_1" }),
			resolved("e4", "call_nested_1", res2, false, "denied by user"),
			// Malformed entries are ignored without failing sync.
			custom("e5", res2, "tool_approval_requested", { toolName: "bash" }),
			custom("e6", res2, "tool_approval_resolved", null),
			custom("e7", res2, "tool_approval_resolved", {
				toolCallId: "call_bad_res",
				toolName: "bash",
				approved: "false",
				resolvedAt: res2,
			}),
			custom("e8", res2, "tool_approval_resolved", {
				toolCallId: "call_missing_approved",
				toolName: "bash",
				resolvedAt: res2,
			}),
		]);

		await syncAllSessions({ workers: 1 });
		expect(await approvals()).toEqual([
			row(sessionFile, "call_bash_1", {
				requested_at: Date.parse(req1),
				request_reason: "unmatched command",
				approved: 1,
				resolved_at: Date.parse(res1),
			}),
			row(sessionFile, "call_nested_1", {
				parent_tool_call_id: "call_eval_1",
				requested_at: Date.parse(req2),
				approved: 0,
				resolved_at: Date.parse(res2),
				resolve_reason: "denied by user",
			}),
		]);
	});

	it("merges request and resolution across incremental tail syncs", async () => {
		const [reqTs, resTs] = ["2026-11-23T11:00:00.000Z", "2026-11-23T11:00:05.000Z"];
		const sessionFile = await writeSession("s2.jsonl", [
			header("s2", reqTs),
			requested("e1", "call_tail_1", reqTs, { parentToolCallId: "call_eval_9", reason: "needs approval" }),
		]);
		const pending = row(sessionFile, "call_tail_1", {
			parent_tool_call_id: "call_eval_9",
			requested_at: Date.parse(reqTs),
			request_reason: "needs approval",
		});

		await syncAllSessions({ workers: 1 });
		expect(await approvals("call_tail_1")).toEqual([pending]);

		await fs.appendFile(sessionFile, `${JSON.stringify(resolved("e2", "call_tail_1", resTs, true))}\n`);
		await syncAllSessions({ workers: 1 });
		expect(await approvals("call_tail_1")).toEqual([{ ...pending, approved: 1, resolved_at: Date.parse(resTs) }]);
	});

	it("deduplicates forked sessions sharing the same toolCallId", async () => {
		const [reqTs, resTs] = ["2026-11-23T12:00:00.000Z", "2026-11-23T12:00:01.000Z"];
		const entries = [
			header("s3", reqTs),
			requested("e1", "call_fork_1", reqTs),
			resolved("e2", "call_fork_1", resTs, true),
		];
		await writeSession("s3-orig.jsonl", entries);
		await writeSession("s3-fork.jsonl", entries);

		await syncAllSessions({ workers: 1 });
		expect(await approvals("call_fork_1")).toHaveLength(1);
	});

	it("merges a resolution recorded only in a fork after the pending source was synced", async () => {
		const [reqTs, resTs] = ["2026-11-23T12:10:00.000Z", "2026-11-23T12:10:04.000Z"];
		const pendingRequest = requested("e1", "call_fork_pending_1", reqTs);
		const origFile = await writeSession("s4-orig.jsonl", [header("s4-orig", reqTs), pendingRequest]);
		await syncAllSessions({ workers: 1 });

		await writeSession("s4-fork.jsonl", [
			header("s4-fork", reqTs),
			pendingRequest,
			resolved("e2", "call_fork_pending_1", resTs, false, "denied in fork"),
		]);
		await syncAllSessions({ workers: 1 });

		expect(await approvals("call_fork_pending_1")).toEqual([
			row(origFile, "call_fork_pending_1", {
				requested_at: Date.parse(reqTs),
				approved: 0,
				resolved_at: Date.parse(resTs),
				resolve_reason: "denied in fork",
			}),
		]);
	});

	it("backfills recent transcripts with up-to-date cursors on upgrade", async () => {
		const [reqTs, resTs] = ["2026-11-23T13:00:00.000Z", "2026-11-23T13:00:02.000Z"];
		const sessionFile = await writeSession("s5-upgrade.jsonl", [
			header("s5", reqTs),
			requested("e1", "call_upgrade_1", reqTs),
			resolved("e2", "call_upgrade_1", resTs, true),
		]);
		const stat = await fs.stat(sessionFile);
		const db = await initDb();
		db.run("DELETE FROM meta WHERE key = 'tool_approvals_v1'");
		db.run("DELETE FROM tool_approvals");
		db.query("INSERT OR REPLACE INTO file_offsets (session_file, offset, last_modified) VALUES (?, ?, ?)").run(
			sessionFile,
			stat.size,
			stat.mtimeMs,
		);
		closeDb();

		await syncAllSessions({ workers: 1 });
		expect(await approvals("call_upgrade_1")).toEqual([
			row(sessionFile, "call_upgrade_1", {
				approved: 1,
				requested_at: Date.parse(reqTs),
				resolved_at: Date.parse(resTs),
			}),
		]);
	});
});

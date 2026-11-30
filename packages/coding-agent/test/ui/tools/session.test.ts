import { expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools";
import { type SessionArgs, sessionPresenter } from "../../../src/ui/tools/session";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));

/** The rows of a settled `session` call. */
function rows(args: unknown, text: string, op: string | undefined, isError = false): string {
	const call = new ToolCall({ id: "session-1", name: "session", presenter: sessionPresenter, args });
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text }], details: op ? { op } : undefined, isError }, false);
	return plainToolRows(call, env, 120).join("\n");
}

test("session results show home paths relative to the home directory", () => {
	const worktree = path.join(os.homedir(), ".omp", "wt", "login");
	const text = `${worktree}  [login]\n${worktree}-b  [other, uncommitted changes] (this session)`;
	const out = rows({ op: "worktree_list" }, text, "worktree_list");
	expect(out).toContain("Session worktree list");
	expect(out).toContain("~/.omp/wt/login");
	expect(out).toContain("~/.omp/wt/login-b");
	expect(out).not.toContain(os.homedir());
});

test("session errors keep home paths with spaces intact and drop terminal control sequences", () => {
	const spaced = path.join(os.homedir(), "my dir", "wt");
	const out = rows({ op: "move" }, `Directory does not exist: ${spaced}\u001b[2J`, "move", true);
	expect(out).toContain("~/my dir/wt");
	expect(out).not.toContain(os.homedir());
	expect(out).not.toContain("\u001b");
});

test("a long worktree list and a long multi-line error stay bounded", () => {
	const list = rows(
		{ op: "worktree_list" },
		Array.from({ length: 200 }, (_, index) => `/wt/${index}`).join("\n"),
		"worktree_list",
	);
	expect(list.length).toBeLessThan(2000);
	const error = rows(
		{ op: "worktree_remove" },
		Array.from({ length: 200 }, () => "y".repeat(3000)).join("\n"),
		"worktree_remove",
		true,
	);
	expect(error.length).toBeLessThan(10000);
});

test("a malformed streamed op renders without control sequences, overflow or a throw", () => {
	const hostile = { op: `bad\u001b[2J${"z".repeat(5000)}` } as SessionArgs;
	const out = rows(hostile, "ok", undefined);
	expect(out).not.toContain("\u001b");
	expect(out.length).toBeLessThan(1000);
	expect(rows({ op: 7 } as SessionArgs, "ok", undefined)).toContain("Session ?");
});

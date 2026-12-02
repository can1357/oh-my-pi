import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { runAnonymizeCommand } from "../src/cli/anonymize-cli";
import { CliUsageError } from "../src/cli/usage-error";
import { collectPendingToolCalls } from "../src/session/exit-diagnostics";
import { convertToLlm } from "../src/session/messages";
import { SessionManager } from "../src/session/session-manager";

const SESSION = `${JSON.stringify({ type: "session", version: 3, id: "01a0c9ac", timestamp: "2026-10-01T00:00:00.000Z", cwd: "/tmp" })}
${JSON.stringify({ type: "message", id: "a1b2c3d4", parentId: null, timestamp: "2026-10-01T00:00:01.000Z", message: { role: "user", content: "keep me", timestamp: 1 } })}
`;

describe("omp anonymize output", () => {
	let tempDir: TempDir;
	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-anonymize-");
	});
	afterEach(() => tempDir.remove());

	it("resumes an anonymized session with a completed read and pending edit without treating text as an image", async () => {
		const seed = SessionManager.inMemory(tempDir.path());
		const toolUse = (content: AssistantMessage["content"]): AssistantMessage => ({
			...createAssistantMessage(""),
			stopReason: "toolUse",
			content,
		});
		seed.appendMessage({ role: "user", content: "Update the invoice parser", timestamp: 1 });
		seed.appendMessage(
			toolUse([{ type: "toolCall", id: "toolu_01read", name: "read", arguments: { path: "a.ts" } }]),
		);
		seed.appendMessage({
			role: "toolResult",
			toolCallId: "toolu_01read",
			toolName: "read",
			content: [{ type: "text", text: "export const customer = 'alice';" }],
			isError: false,
			timestamp: 2,
		});
		seed.appendMessage(
			toolUse([
				{ type: "toolCall", id: "toolu_02edit", name: "edit", arguments: { path: "a.ts", old_string: "a" } },
			]),
		);
		const source = tempDir.join("main.jsonl");
		await Bun.write(source, `${[seed.getHeader(), ...seed.getEntries()].map(e => JSON.stringify(e)).join("\n")}\n`);
		const out = path.join(tempDir.path(), "out");
		await runAnonymizeCommand({ session: source, out });
		const resumed = await SessionManager.open(path.join(out, "session.jsonl"), tempDir.path(), undefined, {
			initialCwd: tempDir.path(),
			suppressBreadcrumb: true,
		});
		try {
			expect(collectPendingToolCalls(resumed.getBranch())).toContainEqual(
				expect.objectContaining({ toolName: "edit", toolCallId: "toolu_02edit" }),
			);
			const model = getBundledModel<"anthropic-messages">("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model");
			const wire = convertAnthropicMessages(convertToLlm(resumed.buildSessionContext().messages), model, false);
			const result = wire
				.flatMap(message => (typeof message.content === "string" ? [] : message.content))
				.find(block => block.type === "tool_result");
			expect(result?.content).toEqual([{ type: "text", text: expect.stringMatching(/^\[redacted #\d+:/) }]);
		} finally {
			await resumed.close();
			await seed.close();
		}
	});

	it.each<[string, Record<string, string>, string, string, string | typeof CliUsageError]>([
		["an --out dir holding the source", { "session.jsonl": SESSION }, "session.jsonl", ".", "would mix the export"],
		[
			"an --out dir inside the raw subagent dir",
			{ "main.jsonl": SESSION, "main/Scout.jsonl": SESSION },
			"main.jsonl",
			"main",
			"would mix the export",
		],
		[
			"a non-empty --out dir",
			{ "main.jsonl": SESSION, "report/raw.txt": "x" },
			"main.jsonl",
			"report",
			"is not empty",
		],
		[
			"a headerless session file",
			{ "notes.jsonl": '{"hello":"world"}\n' },
			"notes.jsonl",
			"out",
			"is not a valid session file",
		],
		[
			"an --out path that is a file",
			{ "main.jsonl": SESSION, "report.zip": "zip" },
			"main.jsonl",
			"report.zip",
			"is not a directory",
		],
		["a directory session argument", {}, path.sep, "out", CliUsageError],
		["an unknown session path", {}, "missing.jsonl", "out", CliUsageError],
	])("refuses %s without writing an export", async (_label, files, session, out, error) => {
		const before = new Map<string, string>();
		for (const [name, text] of Object.entries(files)) {
			await Bun.write(tempDir.join(name), text);
			before.set(name, text);
		}
		const run = runAnonymizeCommand({ session: tempDir.join(session), out: tempDir.join(out) });
		await (typeof error === "string"
			? expect(run).rejects.toThrow(error)
			: expect(run).rejects.toBeInstanceOf(error));
		for (const [name, text] of before) expect(await Bun.file(tempDir.join(name)).text()).toBe(text);
		if (out !== "report.zip") expect(await Bun.file(tempDir.join(out, "session.jsonl")).exists()).toBe(out === ".");
	});

	it("finds subagents next to the real file when the session argument is a symlink", async () => {
		const real = path.join(tempDir.path(), "real", "main.jsonl");
		await Bun.write(real, SESSION);
		await Bun.write(path.join(tempDir.path(), "real", "main", "Scout.jsonl"), SESSION);
		const link = path.join(tempDir.path(), "link.jsonl");
		try {
			await fs.symlink(real, link, "file");
		} catch {
			return; // Symlink creation needs developer mode on Windows; nothing to verify without one.
		}
		const out = path.join(tempDir.path(), "out");
		await runAnonymizeCommand({ session: link, out });
		expect(await Array.fromAsync(new Bun.Glob("subagents/*.jsonl").scan(out))).toHaveLength(1);
	});
});

import { describe, expect, test } from "bun:test";
import { type Agent, type AgentEvent, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { StreamingEditGuard } from "@oh-my-pi/pi-coding-agent/session/stream-guards";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { formatHashlineHeader } from "@oh-my-pi/pi-coding-agent/tools/hashline-format";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

const id = "call-edit-1";
function createGuard(settings = Settings.isolated({ "edit.streamingAbort": true }), cwd = process.cwd()) {
	const aborts: unknown[] = [];
	const guard = new StreamingEditGuard({
		agent: { abort: (reason?: unknown) => aborts.push(reason) } as unknown as Agent,
		settings,
		sessionManager: { getCwd: () => cwd } as SessionManager,
		isDisposed: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		emitNotice() {},
		schedulePostPromptTask() {},
	});
	return { guard, aborts };
}

function event(update: unknown, toolName = "edit"): AgentEvent {
	return { type: "tool_stream_update", toolCallId: id, toolName, update };
}

function streamEdit(tool: EditTool, args: Parameters<EditTool["execute"]>[1], emit: (update: unknown) => void) {
	const stream = tool.openArgStream({ toolCallId: id, toolName: "edit", emit });
	const json = JSON.stringify(args);
	for (let i = 0; i < json.length; i += 7) stream.push(json.slice(i, i + 7));
	stream.end(args);
	return stream;
}

describe("streaming edits", () => {
	test.each(["final-only custom", "revised custom", "revised JSON"])(
		"previews and writes the authoritative edit for %s arguments",
		async delivery => {
			const temp = TempDir.createSync("@stream-final-args-");
			try {
				const tool = new EditTool(fileToolSession(temp.path(), Settings.isolated()), "sloppy");
				const patch = (path: string, value: string) =>
					`*** Edit File: ${path}\n*** Find\noriginal\n*** Replace\n${value}`;
				const args = { input: patch("target.txt", "authoritative") };
				await Bun.write(temp.join("target.txt"), "original\n");
				await Bun.write(temp.join("stale.txt"), "original\n");
				const finalPreview = Promise.withResolvers<unknown>();
				const stream = tool.openArgStream({
					toolCallId: id,
					toolName: "edit",
					customWireName: delivery === "revised JSON" ? undefined : "edit",
					emit(update) {
						if (update && typeof update === "object" && "streaming" in update && update.streaming === false) {
							finalPreview.resolve(update);
						}
					},
				});
				try {
					const stale = patch("stale.txt", "obsolete");
					if (delivery === "revised custom") stream.push(stale);
					if (delivery === "revised JSON") stream.push(JSON.stringify({ input: stale }));
					stream.end(args);
					expect(await finalPreview.promise).toMatchObject({
						files: [{ diff: expect.stringContaining("authoritative") }],
					});
					await tool.execute(id, args);
					expect(await Bun.file(temp.join("target.txt")).text()).toBe("authoritative\n");
					expect(await Bun.file(temp.join("stale.txt")).text()).toBe("original\n");
				} finally {
					stream.cancel();
				}
			} finally {
				temp.removeSync();
			}
		},
	);

	test("executes revised arguments instead of the cached streamed edit", async () => {
		const temp = TempDir.createSync("@stream-revision-");
		try {
			const file = temp.join("sample.jl");
			const initial = "value = original\n";
			await Bun.write(file, initial);
			const session = fileToolSession(temp.path(), Settings.isolated({ "edit.mode": "hashline" }));
			const tool = new EditTool(session, "hashline");
			const header = formatHashlineHeader("sample.jl", getEditStore(session).recordSnapshot(file, initial));
			const stream = streamEdit(tool, { input: `${header}\nPUT 1-1:\n+value = condition ? left : right` }, () => {});
			try {
				const result = await tool.execute(id, {
					input: `${header}\nPUT 1-1:\n+value = if condition\n+    left\n+else\n+    right\n+end`,
				});
				expect(result.isError).not.toBe(true);
				expect(await Bun.file(file).text()).toBe("value = if condition\n    left\nelse\n    right\nend\n");
			} finally {
				stream.cancel();
			}
		} finally {
			temp.removeSync();
		}
	});

	test.each(["patch", "replace"] as const)("aborts only on actionable native %s previews", async mode => {
		const temp = TempDir.createSync("@stream-preview-");
		try {
			const path = "sample.txt";
			await Bun.write(temp.join(path), "alpha\n");
			const settings = Settings.isolated({ "edit.mode": mode, "edit.streamingAbort": true });
			const { guard, aborts } = createGuard(settings, temp.path());
			const tool = new EditTool(fileToolSession(temp.path(), settings), mode);
			const args =
				mode === "patch"
					? { path, edits: [{ diff: "@@\n-missing\n+replacement\n" }] }
					: { path, old_string: "alpha\n", new_string: "alpha\n" };
			const final = Promise.withResolvers<string | undefined>();
			const stream = streamEdit(tool, args, update => {
				guard.maybeAbort(event(update));
				if (!update || typeof update !== "object" || !("streaming" in update) || update.streaming !== false) return;
				const files = "files" in update && Array.isArray(update.files) ? update.files : [];
				const first = files[0] as { error?: string } | undefined;
				final.resolve(first?.error);
			});
			try {
				const error = await final.promise;
				if (mode === "replace") expect(error).toContain("No changes would be made");
				expect(guard.abortTriggered).toBe(mode === "patch");
				expect(aborts).toHaveLength(mode === "patch" ? 1 : 0);
			} finally {
				stream.cancel();
			}
		} finally {
			temp.removeSync();
		}
	});

	test("finishes the preview of another harness's replacement in the engine it runs in", async () => {
		// The patch engine refuses `edits: [{oldText, newText}]` ("Update operation requires diff"), and that final
		// preview once aborted a call that runs as a replacement.
		const temp = TempDir.createSync("@stream-replace-shape-");
		try {
			const path = "sample.txt";
			await Bun.write(temp.join(path), "alpha\n");
			const settings = Settings.isolated({ "edit.mode": "patch", "edit.streamingAbort": true });
			const { guard, aborts } = createGuard(settings, temp.path());
			const tool = new EditTool(fileToolSession(temp.path(), settings), "patch");
			const args = { path, edits: [{ oldText: "alpha", newText: "ALPHA" }] };
			const final = Promise.withResolvers<unknown>();
			const stream = streamEdit(tool, args as never, update => {
				guard.maybeAbort(event(update));
				if (update && typeof update === "object" && "streaming" in update && update.streaming === false) {
					final.resolve(update);
				}
			});
			try {
				expect(await final.promise).toMatchObject({ files: [{ diff: expect.stringContaining("ALPHA") }] });
				expect(aborts).toEqual([]);
				const call = { type: "toolCall" as const, id, name: "edit", arguments: args };
				const registered: Tool = tool;
				const result = await tool.execute(id, validateAgentToolArguments(registered, call) as never);
				expect(result.isError).not.toBe(true);
				expect(await Bun.file(temp.join(path)).text()).toBe("ALPHA\n");
			} finally {
				stream.cancel();
			}
		} finally {
			temp.removeSync();
		}
	});

	test.each([
		[true, "edit", true],
		[true, "read", false],
		[false, "edit", false],
	] as const)("ignores preview errors with abort=%s, tool=%s, streaming=%s", (enabled, toolName, streaming) => {
		const { guard, aborts } = createGuard(Settings.isolated({ "edit.streamingAbort": enabled }));
		guard.maybeAbort(event({ generation: 1, streaming, files: [{ path: "a.ts", error: "bad" }] }, toolName));
		expect(aborts).toEqual([]);
		expect(guard.abortTriggered).toBe(false);
	});

	test("carries the failing file's diagnostic with the tool call and can abort again after reset", () => {
		const { guard, aborts } = createGuard();
		const update = event({
			generation: 1,
			streaming: false,
			files: [{ path: "ok.ts" }, { path: "a.ts", error: "Line 99 does not exist" }],
		});
		guard.maybeAbort(update);
		expect(guard.abortTriggered).toBe(true);
		guard.reset();
		guard.maybeAbort(update);
		expect(aborts).toEqual(
			Array.from({ length: 2 }, () =>
				expect.objectContaining({
					toolCallMessages: { [id]: expect.stringContaining("Line 99 does not exist") },
				}),
			),
		);
	});
});

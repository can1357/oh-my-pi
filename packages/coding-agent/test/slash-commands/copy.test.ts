import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import * as opener from "@oh-my-pi/pi-coding-agent/utils/open";
import { TempDir } from "@oh-my-pi/pi-utils";
import { tuiSlash } from "../helpers/codingagen-29";

const text = (body: string) =>
	({ role: "assistant", content: [{ type: "text", text: body }] }) as unknown as AgentMessage;
const call = (name: string, args: Record<string, unknown>) =>
	({
		role: "assistant",
		content: [{ type: "toolCall", id: "tc-0", name, arguments: args }],
	}) as unknown as AgentMessage;

function harness(messages: AgentMessage[], viewMessages = messages) {
	const copied = spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
	const opened = spyOn(opener, "openPath").mockImplementation(() => {});
	const h = tuiSlash({
		session: { messages },
		viewSession: { messages: viewMessages },
		showCopySelector: vi.fn(),
	});
	return { ...h, copied, opened };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("/copy slash command", () => {
	it.each([
		[
			"code",
			[text("old\n```ts\nconst oldValue = 1;\n```"), text("new\n```sh\necho first\n```\n```py\nprint('last')\n```")],
			"print('last')",
			"Copied code block to clipboard",
		],
		[
			"cmd",
			[call("bash", { command: "echo old" }), call("eval", { language: "py", code: "print(42)" })],
			"print(42)",
			"Copied eval code to clipboard",
		],
		[
			"link",
			[
				text("first https://example.com/old"),
				text("see [docs](https://example.com/docs) and https://example.com/last."),
			],
			"https://example.com/last",
			"Copied link to clipboard",
		],
	])("/copy %s copies the latest match without opening the picker", async (kind, messages, copied, status) => {
		const h = harness(messages);
		expect(await h.run(`/copy ${kind}`)).toBe(true);
		expect(h.copied).toHaveBeenCalledWith(copied);
		expect(h.showStatus).toHaveBeenCalledWith(status);
		expect(h.showCopySelector).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("copies from the focused subagent's transcript, not the main session", async () => {
		const h = harness([text("main\n```ts\nconst main = 1;\n```")], [text("subagent\n```ts\nconst sub = 1;\n```")]);
		await h.run("/copy code");
		expect(h.copied).toHaveBeenCalledWith("const sub = 1;");
	});

	it("reports when there is no link to copy", async () => {
		const h = harness([text("no links")]);
		await h.run("/copy link");
		expect(h.copied).not.toHaveBeenCalled();
		expect(h.showStatus).toHaveBeenCalledWith("No link to copy.");
	});

	it("creates and copies the session's local:// directory with /copy local", async () => {
		using tempDir = TempDir.createSync("@pi-copy-local-");
		const localRoot = path.join(tempDir.path(), "session", "local");
		const h = harness([text("answer")]);
		Object.assign(h.session, { localRoot });
		await h.run("/copy local");
		expect(h.copied).toHaveBeenCalledWith(localRoot);
		expect(fs.statSync(localRoot).isDirectory()).toBe(true);
		expect(h.showCopySelector).not.toHaveBeenCalled();
	});

	it("keeps bare /copy on the picker", async () => {
		const h = harness([text("answer")]);
		expect(await h.run("/copy")).toBe(true);
		expect(h.showCopySelector).toHaveBeenCalledTimes(1);
		expect(h.copied).not.toHaveBeenCalled();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});

describe("/open slash command", () => {
	it("opens the last assistant link with the system opener", async () => {
		const pr = "https://github.com/dalilshorja/dalilshorja/pull/4";
		const h = harness([
			text("older https://example.com/old"),
			text(`CI: https://github.com/dalilshorja/dalilshorja/actions/runs/1 and the PR ${pr}.`),
		]);
		expect(await h.run("/open")).toBe(true);
		expect(h.opened).toHaveBeenCalledWith(pr);
		expect(h.showStatus).toHaveBeenCalledWith(`Opening ${pr}`);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("reports when there is no link and rejects unknown arguments", async () => {
		const h = harness([text("no links")]);
		expect(await h.run("/open")).toBe(true);
		expect(h.showStatus).toHaveBeenCalledWith("No link to open.");
		expect(await h.run("/open code")).toBe(true);
		expect(h.opened).not.toHaveBeenCalled();
	});
});

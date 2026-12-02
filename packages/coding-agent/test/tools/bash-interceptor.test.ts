import { describe, expect, it, vi } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BashInterceptorRule } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { DEFAULT_BASH_INTERCEPTOR_RULES } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool, type BashToolInput } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { checkBashInterception } from "@oh-my-pi/pi-coding-agent/tools/bash-interceptor";

function createBashTool(rules: BashInterceptorRule[]): BashTool {
	const session = {
		settings: Settings.isolated({
			"bashInterceptor.enabled": true,
			"bashInterceptor.patterns": rules,
			"async.enabled": false,
			"bash.autoBackground.enabled": false,
			"bash.autoBackground.thresholdMs": 60_000,
		}),
		getSessionFile: () => null,
	} as unknown as ToolSession;

	return new BashTool(session);
}

describe("BashTool interception", () => {
	it("checks the original command before leading cd normalization", async () => {
		const tool = createBashTool([
			{
				pattern: "^\\s*cd\\s+",
				tool: "bash",
				message: "Do not hide directory changes in the command string.",
			},
		]);

		await expect(
			tool.execute("tool-call", { command: "cd packages/coding-agent && echo ok" }, undefined, undefined, {
				toolNames: ["bash"],
			} as AgentToolContext),
		).rejects.toThrow("Do not hide directory changes");
	});

	it("checks the cwd-normalized command after leading cd normalization", async () => {
		const tool = createBashTool([
			{
				pattern: "^\\s*cat\\s+",
				tool: "read",
				message: "Use read instead.",
			},
		]);

		const command = "cd packages/coding-agent && cat package.json";
		await expect(
			tool.execute("tool-call", { command }, undefined, undefined, {
				toolNames: ["read"],
			} as AgentToolContext),
		).rejects.toThrow(`Use read instead.\n\nOriginal command: ${command}`);
	});
});

describe("compound command interception", () => {
	const rules: BashInterceptorRule[] = [
		{ pattern: "^\\s*git\\s+commit\\b", tool: "commit", message: "Use the commit tool instead." },
	];

	it.each([
		["git commit -m message", true],
		["git add file && git commit -m message", true],
		["git add file; git commit -m message", true],
		["git add file || git commit -m message", true],
		["git add file & git commit -m message", true],
		["git add file\ngit commit -m message", true],
		// A downstream pipe stage reads the previous stage's stdout; the dedicated tool cannot replace it.
		["git add file | git commit -m message", false],
		['GIT_AUTHOR_EMAIL="a@example.com" GIT_AUTHOR_NAME=Dev git commit -m message', true],
		// Quoted, escaped, or commented text.
		["printf '%s\\n' \"git add file && git commit -m message\"", false],
		['echo "git commit"', false],
		["echo git\\ commit", false],
		["echo ok # git commit -m message", false],
		// Redirection targets; `<&` does not split, but a following `&&` still starts a command.
		["echo hi >|git commit -m message", false],
		["echo hi >&git commit -m message", false],
		["echo hi <&3 git commit -m message", false],
		["echo hi <&3 && git commit -m message", true],
		// Unsupported shell syntax adds no matches.
		['echo "$(git commit -m message)"', false],
		["echo `git commit -m message`", false],
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell parameter expansion under test
		["echo ${x:-foo;git commit -m message}", false],
		["( git commit -m message )", false],
		["echo start; { true; git commit -m message; }", false],
		["cat <<'EOF'\ngit commit -m message\nEOF", false],
	])("%s blocks: %p", (command, blocked) => {
		expect(checkBashInterception(command, ["commit"], rules).block).toBe(blocked);
	});

	it("keeps matching a rule written for the complete original input", () => {
		const completeInputRule = [{ ...rules[0], pattern: "^git add file && git commit" }];
		expect(checkBashInterception("git add file && git commit -m message", ["commit"], completeInputRule).block).toBe(
			true,
		);
	});

	it("does not block when the suggested tool is unavailable", () => {
		expect(checkBashInterception("git add file && git commit -m message", [], rules).block).toBe(false);
	});
});

describe("default rules", () => {
	const tools = ["write", "read", "grep", "bash"];

	it.each<[string, string | undefined]>([
		// echo/printf redirects
		["echo hi > out.txt", "write"],
		["echo hi >> out.txt", "write"],
		['printf "%s" foo > /tmp/x', "write"],
		["echo hi >| out.txt", "write"],
		["echo hi > $OUT", "write"],
		["echo result > /dev/null", undefined],
		["echo done > /dev/null 2>&1", undefined],
		['echo x > "/dev/null"', undefined],
		["echo data > ./dev/null", "write"],
		["echo data > /devices/x", "write"],
		["echo data > /dev/null > out.txt", "write"],
		["printf x > /dev/stdout >> real.txt", "write"],
		['echo "a -> b"', undefined],
		["printf 'use 2>&1'", undefined],
		['echo "err" >&2', undefined],
		// A later command's stderr redirect is not echo's.
		['echo "hi"; gcloud auth print-access-token 2>/tmp/tok.err', undefined],
		["echo start\nmake 2>build.err", undefined],
		["echo x > /dev/null; ls > listing.txt", undefined],
		["echo x 2>err.log", undefined],
		["echo x 2>>err.log", undefined],
		["echo x 2>&1 && ls > listing.txt", undefined],
		["ls; echo hi > out.txt", "write"],
		["echo hi 1> out.txt", "write"],
		["echo hi &> out.txt", "write"],
		["echo hi 2>err.txt > out.txt", "write"],
		["echo hi 2>&1 > out.txt", "write"],
		// Escaped separators and input fd duplication.
		["echo foo\\; > out.txt", "write"],
		["echo a \\| b > out.txt", "write"],
		["echo hi <&0 > out.txt", "write"],
		["echo hi 0<&- > out.txt", "write"],
		["echo one\\\ntwo > out.txt", "write"],
		["echo hi <&0", undefined],
		// Separators inside a substitution stay out of the boundary scan.
		["echo $(printf foo; printf bar) > out.txt", "write"],
		["echo `date; ls` > out.txt", "write"],
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell text under test
		["echo ${x:-a;b} > out.txt", "write"],
		["echo $(ls > /dev/null) > out.txt", "write"],
		["echo $(( (1 + 2) * 3 )) > out.txt", "write"],
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell text under test
		["printf %s ${HOME:-${USER}} >> out.txt", "write"],
		["echo $(ls) ; ls > f", undefined],
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell text under test
		["echo ${a:-${b}}; ls 2>e.log", undefined],
		["echo $(printf a; printf b)", undefined],
		// cat goes to read unless its stdout lands in a file.
		["cat > /tmp/f <<'EOF'\nx\nEOF", "write"],
		["cat <<'EOF' > /tmp/f\nx\nEOF", "write"],
		["cat >> log.txt", "write"],
		["cat <<'EOF'\nx\nEOF", undefined],
		["cat file.txt", "read"],
		["cat 2>/dev/null file.txt", "read"],
		["cat 2>&1 file.txt", "read"],
		["cat >&2 file.txt", "read"],
		["cat 2>err.log > out.txt", "write"],
		["cat 2>/dev/null 1>out.txt", "write"],
		["cat &>out.txt", "write"],
		["cat 2>&1 1>out.txt", "write"],
		["cat 2>/dev/null <<'EOF'\nx\nEOF", undefined],
		// grep: standalone and first-stage searches block; stdin consumers do not.
		["grep pattern path", "grep"],
		["rg pattern src", "grep"],
		["grep x file | wc -l", "grep"],
		["printf 'x\\n' | grep x", undefined],
		["tr -d '\\r' < input.log | grep -v '^ *foo'", undefined],
		["printf 'x\\n' |\n # filter\n grep x", undefined],
		["printf 'x\\n' |& grep x", undefined],
		["printf log | tr a b && grep err file", "grep"],
		// Long-running commands go to named bash service mode; finite ones pass.
		["bun run dev", "bash"],
		["vite --host 0.0.0.0", "bash"],
		["lldb ./app", "bash"],
		["bun test --watch", "bash"],
		["nohup server", "bash"],
		["server &", "bash"],
		["git diff -w", undefined],
		["docker compose up -d", undefined],
		["bun test", undefined],
		["printf 'server &'", undefined],
	])("%s -> %p", (command, suggested) => {
		expect(checkBashInterception(command, tools, DEFAULT_BASH_INTERCEPTOR_RULES).suggestedTool).toBe(suggested);
	});

	it("matches commands with many stderr sinks without exponential backtracking", () => {
		const start = performance.now();
		const echo = checkBashInterception(
			// oxlint-disable-next-line no-template-curly-in-string -- literal shell text under test
			"echo hi" + " 2>/dev/null 2>>/dev/null 2>&1 \\; <&0 $(a; b) `c; d` ${e:-f;g}".repeat(20),
			["write"],
			DEFAULT_BASH_INTERCEPTOR_RULES,
		);
		const cat = checkBashInterception(
			`cat${" 2>>/dev/null 2>|e.log".repeat(20)} file.txt`,
			["write", "read"],
			DEFAULT_BASH_INTERCEPTOR_RULES,
		);
		expect(performance.now() - start).toBeLessThan(1000);
		expect(echo.block).toBe(false);
		expect(cat.suggestedTool).toBe("read");
	});
});

describe("default Perl in-place rule", () => {
	it.each([
		`perl -e 'print "re-index\\n"'`,
		"perl script.pl -i",
		"perl -- -i",
		"perl -e 1 -- -i",
		"perl -e -i",
		"perl -e'print q( -i )'",
		"perl -I -include -e 1",
		"perl -Ilib -MList::Util=min -e 1",
		"perl -Ci -e 1",
	])("does not route %s to edit", command => {
		expect(checkBashInterception(command, ["edit"]).block).toBe(false);
	});

	it.each([
		"perl -lpi -e 's/a/b/' f",
		"perl -i.bak -pe 's/a/b/' f",
		"perl -0777 -Mstrict -pi -e 1 f",
		"perl -e 's/a/b/' -pi f",
		"perl -I 'some lib' -ni -e 1 f",
		"perl -C -pi -e 1 f",
		"perl -x -pi f",
	])("routes %s to edit", command => {
		expect(checkBashInterception(command, ["edit"]).suggestedTool).toBe("edit");
	});
});

describe("BashTool argument validation", () => {
	it("preserves async requests so disabled async mode returns the explicit error", async () => {
		const tool = createBashTool([]);
		const args = validateToolArguments(tool, {
			type: "toolCall",
			id: "tool-call",
			name: tool.name,
			arguments: { command: "echo should-not-run", async: true },
		});

		await expect(tool.execute("tool-call", args as unknown as BashToolInput)).rejects.toThrow(
			"Async bash execution is disabled",
		);
	});
});

describe("pre-approval refusal gate", () => {
	const createSession = (settingsOverrides: Record<string, unknown> = {}, toolNames = ["read", "grep", "bash"]) =>
		({
			cwd: process.cwd(),
			hasUI: true,
			getSessionFile: () => null,
			isToolActive: (name: string) => toolNames.includes(name),
			getToolContext: () => ({ toolNames, hasUI: true, ui: {} }) as unknown as AgentToolContext,
			settings: Settings.isolated({
				"async.enabled": true,
				"launch.enabled": true,
				"bashInterceptor.enabled": true,
				"bashInterceptor.patterns": DEFAULT_BASH_INTERCEPTOR_RULES,
				...settingsOverrides,
			}),
		}) as unknown as ToolSession;

	const makeWrapper = (tool: BashTool, select: () => Promise<string>, hasUI = true, rewrittenCommand?: string) => {
		const runner = {
			hasHandlers: (event: string) => rewrittenCommand !== undefined && event === "tool_call",
			emitToolCall: async () => (rewrittenCommand ? { input: { command: rewrittenCommand } } : undefined),
			consumeToolCallEmitted: () => false,
			hasUI: () => hasUI,
			getUIContext: () => ({ select }),
			hasSessionApproval: () => false,
			sessionId: "bash-approval-test",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		return new ExtensionToolWrapper(tool as Tool, runner);
	};

	const alwaysAskCtx = {
		settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
		toolNames: ["read", "grep", "bash"],
	} as unknown as AgentToolContext;

	it("rejects an intercepted command in always-ask mode without prompting", async () => {
		const select = vi.fn(async () => "Approve");
		const wrapper = makeWrapper(new BashTool(createSession()), select);

		await expect(
			wrapper.execute("call-1", { command: "cat package.json" }, undefined, undefined, alwaysAskCtx),
		).rejects.toThrow("Use the `read` tool instead of cat/head/tail");

		expect(select).not.toHaveBeenCalled();
	});
});

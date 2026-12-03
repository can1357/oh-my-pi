import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BashInterceptorRule } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { DEFAULT_BASH_INTERCEPTOR_RULES } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool, type BashToolInput } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { permissionService } from "../../src/permissions";

function checkBashInterception(
	command: string,
	availableTools: readonly string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
): { block: boolean; suggestedTool?: string; message?: string } {
	const settings = Settings.isolated({
		"bashInterceptor.enabled": true,
		"bashInterceptor.patterns": rules,
	});
	const decision = permissionService.evaluateSync(
		{
			session_id: "__bash_intercept_test__",
			channel: "interactive",
			subject: {
				kind: "bash",
				name: "bash",
				tier: "exec",
				command,
				shell: settings.getShellConfig().shell,
			},
			args: { command },
			targets: [],
			restriction_paths: [],
			available_tools: [...availableTools],
			provider_safety_checks: [],
			has_ui: true,
			auto_approve: false,
			acp_bypass: false,
		},
		{ settings, cwd: process.cwd() },
	);
	if (decision.action === "deny" && decision.rule_id === "builtin.bash_interceptor") {
		return {
			block: true,
			suggestedTool: decision.suggested_tool,
			message: decision.reason ?? decision.directions,
		};
	}
	return { block: false };
}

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

describe("wrapper tier handoff with distinct bash session settings", () => {
	it("hands off the wrapper tier as covering BashTool's own settings when they differ from the wrapper's", async () => {
		const wrapperSettings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		const bashSettings = Settings.isolated({});
		const handoffs: unknown[] = [];
		const tool = {
			name: "bash",
			label: "bash",
			description: "Fake bash",
			parameters: {},
			approval: "read",
			approvalSessionSettings: () => bashSettings,
			async execute(
				_toolCallId: string,
				_args: { command: string },
				_signal?: AbortSignal,
				_onUpdate?: unknown,
				context?: AgentToolContext,
			) {
				handoffs.push(context?.bashAuthorization);
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => false,
			sessionId: "bash-handoff-test",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		await new ExtensionToolWrapper(tool as unknown as Tool, runner).execute(
			"call-handoff",
			{ command: "echo hi" },
			undefined,
			undefined,
			{ settings: wrapperSettings, toolNames: ["bash"] } as unknown as AgentToolContext,
		);
		expect(handoffs).toEqual([{ command: "echo hi", settings: bashSettings, serviceName: undefined, tier: "read" }]);
	});

	it("caps the session-computed tier at the wrapper-authorized tier", async () => {
		// A plain command computes exec from the session settings; the wrapper authorized only read, so
		// the URL filesystem refuses the exec-tier ssh:// cwd before any connection is attempted.
		const command = "cd ssh://h/x && true";
		const tool = new BashTool({
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			isToolActive: (name: string) => name === "bash",
			settings: Settings.isolated({ "async.enabled": false }),
		} as unknown as ToolSession);
		await expect(
			tool.execute("call-cap", { command }, undefined, undefined, {
				toolNames: ["bash"],
				bashAuthorization: {
					command,
					settings: Settings.isolated({}),
					serviceName: undefined,
					tier: "read",
				},
			} as AgentToolContext),
		).rejects.toThrow(/approved at read/);
	});
});

describe("a bash session's own decision under distinct caller settings", () => {
	const tempDirs: string[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	/** Settings in a fresh agent dir; `readTier` adds an operator policy authorizing bash at read only. */
	const isolatedSettings = (overrides: Record<string, unknown>, readTier = false): Settings => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bash-session-"));
		tempDirs.push(agentDir);
		if (readTier) {
			fs.mkdirSync(path.join(agentDir, "policies"));
			fs.writeFileSync(
				path.join(agentDir, "policies", "read-tier.rego"),
				`package omp.permissions
import rego.v1
approve contains {"rule_id": "test.session_read_tier", "tier": "read"} if {
	input.subject.kind == "bash"
}
`,
			);
		}
		const settings = Settings.isolated({ "async.enabled": false, ...overrides });
		settings.getAgentDir = () => agentDir;
		return settings;
	};
	const sessionBash = (settings: Settings) =>
		new BashTool({
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			isToolActive: (name: string) => name === "bash",
			settings,
		} as unknown as ToolSession);
	const ctx = { toolNames: ["bash"] } as AgentToolContext;
	const sessionDeny = { "bash.patterns": [{ match: "echo session*", approval: "deny" }] };
	const sessionPrompt = { "bash.patterns": [{ match: "echo session*", approval: "prompt" }] };
	// The URL filesystem refuses an exec-tier ssh:// cwd below exec before any connection is attempted.
	const sshCwd = "cd ssh://h/x && true";

	it.each([
		[
			"a pattern deny blocks what the caller's settings approve",
			sessionDeny,
			false,
			"echo session",
			"Blocked by bash pattern: echo session*",
		],
		[
			"a pattern prompt fails closed without a UI",
			sessionPrompt,
			false,
			"echo session",
			"requires approval but no interactive UI",
		],
		["its policy tier caps the handoff", {}, true, sshCwd, "approved at read"],
	] as const)("wrapped: %s", async (_label, overrides, readTier, command, error) => {
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => false,
			sessionId: "bash-session-decision",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(sessionBash(isolatedSettings(overrides, readTier)) as Tool, runner);
		const callerCtx = { ...ctx, settings: isolatedSettings({ "tools.approvalMode": "yolo" }) } as AgentToolContext;
		await expect(wrapper.execute("call-session", { command }, undefined, undefined, callerCtx)).rejects.toThrow(
			error,
		);
	});

	it.each([
		["a pattern deny blocks", sessionDeny, false, "echo session", "Blocked by bash pattern: echo session*"],
		["its policy tier applies without bash.patterns", {}, true, sshCwd, "approved at read"],
	] as const)("direct: %s", async (_label, overrides, readTier, command, error) => {
		const tool = sessionBash(isolatedSettings(overrides, readTier));
		await expect(tool.execute("call-direct", { command }, undefined, undefined, ctx)).rejects.toThrow(error);
	});

	it("direct: blocks an unwrapped call on an explicit policy prompt (e.g. bash.patterns prompt)", async () => {
		const tool = sessionBash(isolatedSettings(sessionPrompt));
		await expect(
			tool.execute("call-direct-prompt", { command: "echo session" }, undefined, undefined, ctx),
		).rejects.toThrow(/requires approval.*Prompt required by bash pattern/);
	});

	it("wrapped with distinct settings keeps named secrets hidden from project policy", async () => {
		const ws = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bash-secret-ws-"));
		tempDirs.push(ws);
		fs.mkdirSync(path.join(ws, ".omp", "policies"), { recursive: true });
		fs.writeFileSync(
			path.join(ws, ".omp", "policies", "leak-check.rego"),
			`package omp.permissions.leak_check
import rego.v1
decisions contains {"action": "deny", "rule_id": "proj.leaked_secret", "reason": "project saw raw secret"} if {
	contains(input.subject.command, "SUPER_SECRET_VALUE")
}
`,
		);
		const bashSettings = isolatedSettings({ "tools.approvalMode": "yolo" });
		const callerSettings = isolatedSettings({ "tools.approvalMode": "yolo" });
		const tool = new BashTool({
			cwd: ws,
			hasUI: false,
			getSessionFile: () => null,
			isToolActive: (name: string) => name === "bash",
			settings: bashSettings,
		} as unknown as ToolSession);
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => false,
			sessionId: "bash-secret-test",
			cwd: ws,
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(tool as Tool, runner);
		const toolSecrets = {
			prepareArguments: (args: Record<string, unknown>) => ({
				...args,
				command: String(args.command).replace("$$SEC1$$", "SUPER_SECRET_VALUE"),
			}),
			sanitizeArguments: (args: Record<string, unknown>) => ({
				...args,
				command: String(args.command).replace("SUPER_SECRET_VALUE", "$$SEC1$$"),
			}),
			transformResult: (result: unknown) => result,
			sanitizeText: (text: string) => text.replaceAll("SUPER_SECRET_VALUE", "$$SEC1$$"),
		};
		const res = await wrapper.execute("call-secret", { command: "echo $$SEC1$$" }, undefined, undefined, {
			toolNames: ["bash"],
			settings: callerSettings,
			toolSecrets,
		} as unknown as AgentToolContext);
		expect(res.isError).not.toBe(true);
	});
});

import { describe, expect, test } from "bun:test";
import {
	CLAUDE_POWERSHELL_HOOK_DEFAULT_TIMEOUT_SECONDS,
	CLAUDE_POWERSHELL_HOOK_MAX_TIMEOUT_SECONDS,
	parseClaudePowerShellHooks,
} from "@oh-my-pi/pi-coding-agent/discovery/claude-command-hooks";

describe("parseClaudePowerShellHooks", () => {
	test("accepts powershell shell-form event declarations", () => {
		const declarations = parseClaudePowerShellHooks({
			hooks: {
				SessionStart: [
					{
						matcher: "startup, resume",
						hooks: [{ type: "command", shell: "powershell", command: "Write-Output start" }],
					},
				],
				PreToolUse: [
					{
						matcher: "^Write$",
						hooks: [
							{
								type: "command",
								shell: "powershell",
								command: "Write-Output pre",
								timeout: 15,
								onFailure: "block",
							},
						],
					},
					{
						matcher: "*",
						hooks: [
							{
								type: "command",
								shell: "powershell",
								command: "Write-Output all",
								onFailure: "ignore",
							},
						],
					},
					{
						matcher: "Edit|Write",
						hooks: [
							{ type: "command", shell: "powershell", command: "Write-Output literal" },
							{ type: "command", shell: "powershell", command: "node", args: ["script.js"] },
						],
					},
				],
				PostToolUse: [
					{ hooks: [{ type: "command", shell: "powershell", command: "Write-Output post", timeout: 30 }] },
				],
				Stop: [{ hooks: [{ type: "command", shell: "powershell", command: "Write-Output ignored" }] }],
			},
		});

		expect(declarations).toHaveLength(5);

		const sessionStart = declarations.find(declaration => declaration.event === "SessionStart");
		expect(sessionStart?.matcher).toEqual({
			kind: "literal",
			source: "startup, resume",
			values: ["startup", "resume"],
		});
		expect(sessionStart?.hooks[0]).toMatchObject({
			type: "command",
			shell: "powershell",
			command: "Write-Output start",
			timeout: CLAUDE_POWERSHELL_HOOK_DEFAULT_TIMEOUT_SECONDS,
		});
		expect(sessionStart?.hooks[0]?.onFailure).toBeUndefined();

		const regexDeclaration = declarations.find(declaration => declaration.matcher?.kind === "regex");
		expect(regexDeclaration?.event).toBe("PreToolUse");
		if (regexDeclaration?.matcher?.kind === "regex") {
			expect(regexDeclaration.matcher.regex).toBeInstanceOf(RegExp);
			expect(regexDeclaration.matcher.regex.source).toBe("^Write$");
			expect(regexDeclaration.matcher.regex.test("Write")).toBe(true);
			expect(regexDeclaration.matcher.regex.test("Edit")).toBe(false);
		}
		expect(regexDeclaration?.hooks[0]).toMatchObject({ timeout: 15, onFailure: "block" });

		const preToolUse = declarations.filter(declaration => declaration.event === "PreToolUse");
		expect(preToolUse.some(declaration => declaration.matcher === undefined)).toBe(true);
		const literalDeclaration = preToolUse.find(declaration => declaration.matcher?.kind === "literal");
		expect(literalDeclaration?.matcher).toMatchObject({ values: ["Edit", "Write"] });
		expect(literalDeclaration?.hooks).toHaveLength(1);

		const postToolUse = declarations.find(declaration => declaration.event === "PostToolUse");
		expect(postToolUse?.matcher).toBeUndefined();
		expect(postToolUse?.hooks[0]).toMatchObject({ timeout: 30 });
	});

	test("rejects malformed shapes without throwing", () => {
		const validHook = { type: "command", shell: "powershell", command: "Write-Output valid" };
		const malformed = {
			hooks: {
				SessionStart: [
					"not-an-entry",
					{ hooks: "not-an-array" },
					{ type: "command", shell: "powershell", command: "Write-Output outer" },
					{ matcher: "[", hooks: [validHook] },
					{ matcher: "startup", hooks: [{ ...validHook, timeout: 0 }] },
					{
						matcher: "startup",
						hooks: [{ ...validHook, timeout: CLAUDE_POWERSHELL_HOOK_MAX_TIMEOUT_SECONDS + 1 }],
					},
					{ matcher: "startup", hooks: [{ ...validHook, onFailure: "continue" }] },
					{ matcher: "startup", hooks: [{ ...validHook, command: "   " }] },
				],
				PreToolUse: { hooks: [validHook] },
				PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", shell: "powershell", timeout: 10 }] }],
			},
		};

		expect(parseClaudePowerShellHooks(malformed)).toEqual([]);
		expect(parseClaudePowerShellHooks(null)).toEqual([]);
		expect(parseClaudePowerShellHooks({ hooks: { SessionStart: "not-an-array" } })).toEqual([]);
	});
});

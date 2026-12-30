import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-shell-helper");

const CELLS = {
	js: [
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
		"const quoted = await sh`sleep 0.2; printf '%s|' ${['a b', \"c'd\"]} ${'$HOME'}`;",
		"await sh('cd sub');",
		"const cwd = (await sh('pwd -P')).trim();",
		"let failure;",
		"try { await sh('echo boom; exit 3'); } catch (error) { failure = { name: error.name, code: error.exitCode, output: error.output }; }",
		"print('RESULT ' + JSON.stringify({ quoted, cwd, failure }));",
	].join("\n"),
	py: [
		"import json",
		"quoted = sh(\"sleep 0.2; printf '%s|' 'a b' $(echo nested)\")",
		'sh("cd sub")',
		'cwd = sh("pwd -P").strip()',
		"try:",
		'    sh("echo boom; exit 3")',
		"except ShellError as error:",
		'    failure = {"name": type(error).__name__, "code": error.exit_code, "output": error.output}',
		'print("RESULT " + json.dumps({"quoted": quoted, "cwd": cwd, "failure": failure}))',
	].join("\n"),
};

const TIMEOUT_CASES = {
	js: ["sh('sleep 5')", "sh`sleep 5`", "sh('sleep 5', { timeout: 60 })", "sh('sleep 5', { timeout: 0 })"],
	py: ["sh('sleep 5')", "sh('sleep 5', 60)", "sh('sleep 5', 0)"],
};

function timeoutCell(language: "js" | "py", expr: string): string {
	if (language === "js") {
		return [
			"let failure = null;",
			`try { await ${expr}; } catch (error) { failure = { name: error.name, code: error.exitCode ?? null, message: error.message }; }`,
			"print('RESULT ' + JSON.stringify({ failure }));",
		].join("\n");
	}
	return [
		"import json",
		"failure = None",
		"try:",
		`    ${expr}`,
		"except ShellError as error:",
		"    failure = {'name': type(error).__name__, 'code': error.exit_code, 'message': str(error)}",
		"print('RESULT ' + json.dumps({'failure': failure}))",
	].join("\n");
}

async function executeCell(
	language: "js" | "py",
	code: string,
	timeout: number,
	session: ToolSession = sandbox.session({}),
	callId = "call",
) {
	const result = await new EvalTool(session).execute(callId, { language, code, timeout });
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	return { result, text };
}

function parseResult(text: string): Record<string, unknown> {
	const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
	if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
	return JSON.parse(line.slice("RESULT ".length));
}

async function runCell(language: "js" | "py"): Promise<Record<string, unknown>> {
	await fs.mkdir(path.join(sandbox.dir(), "sub"));
	const { text } = await executeCell(language, CELLS[language], 60);
	return parseResult(text);
}

const QUOTED = { js: "a b|c'd|$HOME|", py: "a b|nested|" };

const LONGER_TIMEOUT_CELLS = {
	js: 'print("OUT " + (await sh("sleep 2; echo done", { timeout: 5 })).trim())',
	py: 'print("OUT " + sh("sleep 2; echo done", timeout=5).strip())',
};

const WATCHDOG_CELLS = {
	js: 'print("OUT " + (await sh("sleep 10; echo done", { timeout: 0 })).trim())',
	py: 'print("OUT " + sh("sleep 10; echo done", timeout=0).strip())',
};

describe("eval sh helper", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: quotes arguments, starts each command in the session cwd, and throws ShellError without backgrounding`,
			async () => {
				expect(await runCell(language)).toEqual({
					quoted: QUOTED[language],
					cwd: await fs.realpath(sandbox.dir()),
					failure: { name: "ShellError", code: 3, output: "boom\n" },
				});
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: reports the effective timeout in ShellError when tools.maxTimeout caps the command`,
			async () => {
				// One cell per case keeps each 0.25s command well below the 1s minimum eval cell timeout.
				const session = sandbox.session({ "tools.maxTimeout": 0.25 });
				for (const [index, expr] of TIMEOUT_CASES[language].entries()) {
					const { text } = await executeCell(language, timeoutCell(language, expr), 60, session, `call-${index}`);
					expect(parseResult(text)).toEqual({
						failure: { name: "ShellError", code: null, message: "$ sleep 5: timed out after 0.25s" },
					});
				}
			},
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: explicit sh() timeout outlasts a shorter cell timeout`,
			async () => {
				const { result, text } = await executeCell(language, LONGER_TIMEOUT_CELLS[language], 1);
				expect(result.details?.isError).toBeFalsy();
				expect(text.trim()).toBe("OUT done");
			},
			15_000,
		);

		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: sh() without a timeout still stops on the cell watchdog`,
			async () => {
				const { result, text } = await executeCell(language, WATCHDOG_CELLS[language], 1);
				expect(result.details?.isError).toBe(true);
				expect(text).toContain("timed out after 1s");
			},
			15_000,
		);
	}
});

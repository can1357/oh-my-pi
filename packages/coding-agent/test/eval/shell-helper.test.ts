import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-shell-helper");

// Text a shell would expand: command substitution, a variable, a glob, and a newline.
// oxlint-disable-next-line no-template-curly-in-string -- literal shell text under test
const ARGV_TEXT = "`echo sub` $(echo sub) ${HOME} * line\nbreak";

const CELLS = {
	js: [
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
		"const quoted = await sh`sleep 0.2; printf '%s|' ${['a b', \"c'd\"]} ${'$HOME'}`;",
		"const argv = await sh(['printf', '%s|', ARGV_TEXT, \"it's\"]);",
		"await sh('cd sub');",
		"const cwd = (await sh('pwd -P')).trim();",
		"let failure;",
		"try { await sh('echo boom; exit 3'); } catch (error) { failure = { name: error.name, code: error.exitCode, output: error.output }; }",
		"print('RESULT ' + JSON.stringify({ quoted, argv, cwd, failure }));",
	].join("\n"),
	py: [
		"import json",
		"quoted = sh(\"sleep 0.2; printf '%s|' 'a b' $(echo nested)\")",
		'argv = sh(["printf", "%s|", ARGV_TEXT, "it\'s"])',
		'sh("cd sub")',
		'cwd = sh("pwd -P").strip()',
		"try:",
		'    sh("echo boom; exit 3")',
		"except ShellError as error:",
		'    failure = {"name": type(error).__name__, "code": error.exit_code, "output": error.output}',
		'print("RESULT " + json.dumps({"quoted": quoted, "argv": argv, "cwd": cwd, "failure": failure}))',
	].join("\n"),
};

async function runCell(language: "js" | "py"): Promise<Record<string, unknown>> {
	await fs.mkdir(path.join(sandbox.dir(), "sub"));
	const session = sandbox.session({});
	const code = CELLS[language].replace("ARGV_TEXT", JSON.stringify(ARGV_TEXT));
	const result = await new EvalTool(session).execute("call", { language, code, timeout: 60 });
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
	if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
	return JSON.parse(line.slice("RESULT ".length));
}

const QUOTED = { js: "a b|c'd|$HOME|", py: "a b|nested|" };

describe("eval sh helper", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: quotes arguments, passes argv lists unparsed, starts each command in the session cwd, and throws ShellError without backgrounding`,
			async () => {
				expect(await runCell(language)).toEqual({
					quoted: QUOTED[language],
					argv: `${ARGV_TEXT}|it's|`,
					cwd: await fs.realpath(sandbox.dir()),
					failure: { name: "ShellError", code: 3, output: "boom\n" },
				});
			},
		);
	}

	it("js: rejects an empty argv list and a non-string argv element", async () => {
		const session = sandbox.session({});
		const code = [
			"const errors = [];",
			"for (const argv of [[], ['ls', 3]]) {",
			"  try { await sh(argv); errors.push(null); } catch (error) { errors.push(error.message); }",
			"}",
			"print('RESULT ' + JSON.stringify(errors));",
		].join("\n");
		const result = await new EvalTool(session).execute("call", { language: "js", code, timeout: 60 });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
		if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
		const [empty, nonString] = JSON.parse(line.slice("RESULT ".length));
		expect(empty).toContain("sh() argv list must name a program");
		expect(nonString).toContain("sh() argv list must contain only strings");
	});
});

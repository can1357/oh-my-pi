import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $which } from "@oh-my-pi/pi-utils/which";
import {
	analyzePowerShell,
	PowerShellAnalysisInputTooLargeError,
	type PowerShellEdition,
} from "@oh-my-pi/pi-coding-agent/exec/powershell-analysis";

function editionAvailable(edition: PowerShellEdition): boolean {
	if ($which(edition) || $which(`${edition}.exe`)) return true;
	if (process.platform !== "win32") return false;
	if (edition === "powershell") {
		const systemRoot = process.env.SystemRoot?.trim() || process.env.SYSTEMROOT?.trim() || "C:\\Windows";
		return fs.existsSync(path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
	}
	const programFiles = process.env.ProgramFiles?.trim() || process.env.ProgramW6432?.trim() || "C:\\Program Files";
	return fs.existsSync(path.win32.join(programFiles, "PowerShell", "7", "pwsh.exe"));
}

for (const edition of ["pwsh", "powershell"] as const) {
	describe.skipIf(!editionAvailable(edition))(`powershell-analysis (${edition})`, () => {
		const analyze = (command: string) => analyzePowerShell(command, { edition, timeoutMs: 10_000 });

		it("decodes static literal argv through the real parser", async () => {
			const unicodeArgument = "caf\u00e9 \u6f22\u5b57";
			const analysis = await analyze(`GiT status --short 'a b' "c\`nd" '${unicodeArgument}'`);

			expect(analysis.valid).toBe(true);
			expect(analysis.analysisComplete).toBe(true);
			expect(analysis.parseErrors).toEqual([]);
			expect(analysis.invocations).toHaveLength(1);
			const invocation = analysis.invocations[0]!;
			expect(invocation.resolution).toBe("static");
			expect(invocation.literal?.commandName).toBe("GiT");
			expect(invocation.literal?.canonicalCommandName).toBe("git");
			expect(invocation.literal?.argv).toEqual(["GiT", "status", "--short", "a b", "c\nd", unicodeArgument]);
			expect(invocation.literal?.canonicalArgv).toEqual([
				"git",
				"status",
				"--short",
				"a b",
				"c\nd",
				unicodeArgument,
			]);
			expect(invocation.elements[3]).toMatchObject({ raw: "'a b'", value: "a b", isLiteral: true });
			expect(invocation.elements[4]).toMatchObject({ raw: '"c`nd"', value: "c\nd", isLiteral: true });
		});

		it("reports literal redirection I/O and pipeline control without disturbing static invocations", async () => {
			const analysis = await analyze(
				"Get-ChildItem 'C:\\' 2>> 'err.txt' > 'out.txt' 3>&1 | Select-Object -First 1; echo hi > $out",
			);

			expect(analysis.valid).toBe(true);
			expect(analysis.control.hasPipelines).toBe(true);
			expect(analysis.control.hasRedirections).toBe(true);
			expect(analysis.invocations).toHaveLength(3);
			const [producer, consumer, dynamicRedirection] = analysis.invocations;
			expect(producer?.resolution).toBe("static");
			expect(producer?.redirections.map(redirection => redirection.kind)).toEqual(["file", "file", "merge"]);
			expect(producer?.redirections[0]).toMatchObject({
				fromStream: "Error",
				append: true,
				target: { isLiteral: true, value: "err.txt", raw: "'err.txt'" },
			});
			expect(producer?.redirections[1]).toMatchObject({
				fromStream: "Output",
				append: false,
				target: { isLiteral: true, value: "out.txt", raw: "'out.txt'" },
			});
			expect(producer?.redirections[2]).toMatchObject({ fromStream: "Warning", toStream: "Output" });
			expect(consumer?.resolution).toBe("static");
			expect(consumer?.literal?.canonicalArgv).toEqual(["select-object", "-First", "1"]);
			expect(dynamicRedirection?.resolution).toBe("withheld");
			expect(dynamicRedirection?.withheldReasons).toEqual(["dynamic-redirection-target"]);
			expect(dynamicRedirection?.literal?.canonicalArgv).toEqual(["echo", "hi"]);
			expect(dynamicRedirection?.redirections[0]?.target).toMatchObject({ isLiteral: false, kind: "variable" });
		});

		it("withholds dynamic constructs while retaining nested literal candidates", async () => {
			const analysis = await analyze('echo "outer $(git status)"; & { Write-Output hi }; function x { git inside }');

			expect(analysis.valid).toBe(true);
			expect(analysis.invocationsTotal).toBe(5);
			expect(analysis.hasUnresolvedDynamicConstructs).toBe(true);
			expect(analysis.dynamicConstructs.map(construct => construct.kind)).toEqual(
				expect.arrayContaining([
					"expandable-string",
					"subexpression",
					"scriptblock",
					"function",
					"invocation-operator",
				]),
			);

			const [outer, nested, scriptblockInvocation, scriptblockInner, functionInner] = analysis.invocations;
			expect(outer?.resolution).toBe("withheld");
			expect(outer?.withheldReasons).toContain("nonliteral-command-element");
			expect(scriptblockInvocation?.invocationOperator).toBe("call");
			expect(scriptblockInvocation?.resolution).toBe("withheld");

			expect(nested?.literal?.canonicalArgv).toEqual(["git", "status"]);
			expect(nested?.resolution).toBe("withheld");
			expect(nested?.nesting).toContain("subexpression");
			expect(scriptblockInner?.literal?.canonicalArgv).toEqual(["write-output", "hi"]);
			expect(scriptblockInner?.nesting).toContain("scriptblock");
			expect(functionInner?.literal?.canonicalArgv).toEqual(["git", "inside"]);
			expect(functionInner?.nesting).toContain("function");
		});

		it("keeps literal argv available when invocation syntax itself is withheld", async () => {
			const analysis = await analyze('& "git" status');

			expect(analysis.valid).toBe(true);
			expect(analysis.invocations).toHaveLength(1);
			const invocation = analysis.invocations[0]!;
			expect(invocation.invocationOperator).toBe("call");
			expect(invocation.resolution).toBe("withheld");
			expect(invocation.withheldReasons).toContain("invocation-operator");
			expect(invocation.literal?.canonicalArgv).toEqual(["git", "status"]);
			expect(analysis.hasUnresolvedDynamicConstructs).toBe(true);
		});

		it("treats candidate source strictly as parser data", async () => {
			const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-powershell-analysis-"));
			try {
				const marker = path.join(directory, "marker.txt");
				const markerLiteral = `'${marker.replaceAll("'", "''")}'`;
				const analysis = await analyze(`& { New-Item -Path ${markerLiteral} -ItemType File -Force }`);

				expect(analysis.valid).toBe(true);
				expect(analysis.invocations[0]?.resolution).toBe("withheld");
				expect(fs.existsSync(marker)).toBe(false);
			} finally {
				await fs.promises.rm(directory, { recursive: true, force: true });
			}
		});

		it("bounds invocation output while reporting total candidates", async () => {
			const command = Array.from({ length: 300 }, (_, index) => `echo item${index}`).join(";");
			const analysis = await analyze(command);

			expect(analysis.valid).toBe(true);
			expect(analysis.invocations).toHaveLength(256);
			expect(analysis.invocationsTotal).toBe(300);
			expect(analysis.truncation.invocations).toBe(true);
			expect(analysis.analysisComplete).toBe(false);
		});

		it("returns typed parse errors with source positions", async () => {
			const analysis = await analyze('echo "unterminated');

			expect(analysis.valid).toBe(false);
			expect(analysis.analysisComplete).toBe(false);
			expect(analysis.parseErrors.length).toBeGreaterThan(0);
			const error = analysis.parseErrors[0]!;
			expect(error.errorId).toBe("TerminatorExpectedAtEndOfString");
			expect(error.incompleteInput).toBe(true);
			expect(error.message).toContain("terminator");
			expect(error.startLine).toBe(1);
			expect(error.startColumn).toBeGreaterThan(1);
			expect(error.endOffset).toBeGreaterThan(error.startOffset);
		});

		if (edition === "pwsh") {
			it("accepts PowerShell 7 pipeline chain operators in the active syntax", async () => {
				const analysis = await analyze("echo one && echo two");

				expect(analysis.valid).toBe(true);
				expect(analysis.control.hasPipelineChainOperators).toBe(true);
				expect(analysis.invocationsTotal).toBe(2);
			});
		} else {
			it("reports PowerShell 7 pipeline chain operators as invalid Windows PowerShell 5.1 syntax", async () => {
				const analysis = await analyze("echo one && echo two");

				expect(analysis.valid).toBe(false);
				expect(analysis.analysisComplete).toBe(false);
				expect(analysis.parseErrors.length).toBeGreaterThan(0);
				expect(analysis.invocationsTotal).toBe(2);
			});
		}
	});
}

describe("powershell-analysis bounds", () => {
	it("rejects oversized input before launching a parser process", async () => {
		await expect(analyzePowerShell("x".repeat(33), { maxInputBytes: 32 })).rejects.toBeInstanceOf(
			PowerShellAnalysisInputTooLargeError,
		);
	});

	it("honors an already-aborted caller signal before launching a parser process", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(analyzePowerShell("echo hi", { signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
	});
});

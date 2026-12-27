/**
 * SwiftLint CLI-based linter client.
 * Runs `swiftlint lint --reporter json` and converts violations to LSP diagnostics.
 */
import type { Diagnostic, LinterClient, ServerConfig } from "../../lsp/types";
import { type LinterCliLimits, linterBoundError, runLinterCli } from "./biome-client";

/** Shape of a single violation from `swiftlint lint --reporter json`. */
interface SwiftLintViolation {
	character: number;
	line: number;
	reason: string;
	rule_id: string;
	severity: "Error" | "Warning";
}

export class SwiftLintClient implements LinterClient {
	#config: ServerConfig;
	#cwd: string;
	#limits: LinterCliLimits;

	static create(config: ServerConfig, cwd: string): LinterClient {
		return new SwiftLintClient(config, cwd);
	}

	constructor(config: ServerConfig, cwd: string, limits: LinterCliLimits = {}) {
		this.#config = config;
		this.#cwd = cwd;
		this.#limits = limits;
	}

	/** SwiftLint doesn't support formatting. */
	async format(_filePath: string, content: string): Promise<string> {
		return content;
	}

	async lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[]> {
		const args = ["lint", "--quiet", "--reporter", "json", filePath];
		const result = await runLinterCli(this.#config.resolvedCommand ?? "swiftlint", args, this.#cwd, signal, {
			...this.#limits,
			budgetMs,
		});
		if (result.exceeded) throw linterBoundError("SwiftLint", result.exceeded);
		// swiftlint exits non-zero when violations are found; only empty stdout is a failure.
		const { stdout } = result;
		if (!stdout) return [];
		const diagnostics: Diagnostic[] = [];
		try {
			const violations: SwiftLintViolation[] = JSON.parse(stdout);
			for (const v of violations) {
				// SwiftLint lines/characters are 1-based; LSP is 0-based
				const pos = { line: Math.max(0, v.line - 1), character: Math.max(0, v.character - 1) };
				diagnostics.push({
					range: { start: pos, end: { ...pos } },
					severity: v.severity === "Error" ? 1 : 2,
					message: v.reason,
					source: "swiftlint",
					code: v.rule_id,
				});
			}
		} catch {
			// Keep any diagnostics preceding a malformed violation.
		}
		return diagnostics;
	}
}

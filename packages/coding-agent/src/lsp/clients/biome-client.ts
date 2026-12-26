/**
 * Biome CLI-based linter client.
 * Uses Biome's CLI with JSON output instead of LSP (which has stale diagnostics issues).
 */
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import type { Diagnostic, DiagnosticSeverity, LinterClient, ServerConfig } from "../../lsp/types";

/**
 * A single diagnostic from Biome's `--reporter=json` output (Biome 2.x).
 * Positions are 1-indexed `{ line, column }` pairs; the path is relative to the CLI's cwd.
 */
interface BiomeDiagnostic {
	category: string; // e.g., "lint/correctness/noUnusedVariables"
	severity: string;
	message: string;
	location?: {
		path?: string;
		start?: { line: number; column: number };
		end?: { line: number; column: number };
	};
}

const SEVERITIES: Record<string, DiagnosticSeverity> = { error: 1, warning: 2, info: 3, hint: 4 };

/** Run a linter CLI; a spawn failure surfaces as `exitCode: -1` with the error in stderr. */
export async function runLinterCli(
	command: string,
	args: string[],
	cwd: string,
	signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
	try {
		const proc = Bun.spawn([command, ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true, signal });
		const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
		const exitCode = await proc.exited;
		signal?.throwIfAborted();
		return { stdout, stderr, exitCode };
	} catch (err) {
		if (signal?.aborted) throw err;
		return { stdout: "", stderr: String(err), exitCode: -1 };
	}
}

// Surface broken-binary / CLI failures once instead of silently reporting
// "no diagnostics" forever (and instead of spamming every writethrough).
const reportedBiomeFailures = new Set<string>();

function warnBiomeOnce(key: string, message: string, meta: Record<string, unknown>): void {
	if (reportedBiomeFailures.has(key)) return;
	reportedBiomeFailures.add(key);
	logger.warn(message, meta);
}

/** Biome CLI-based linter client: parses `--reporter=json` output into LSP diagnostics. */
export class BiomeClient implements LinterClient {
	#config: ServerConfig;
	#cwd: string;

	static create(config: ServerConfig, cwd: string): LinterClient {
		return new BiomeClient(config, cwd);
	}

	constructor(config: ServerConfig, cwd: string) {
		this.#config = config;
		this.#cwd = cwd;
	}

	async format(filePath: string, content: string): Promise<string> {
		// Keep the standalone LinterClient contract: callers supply the content to
		// format, regardless of what is currently on disk.
		await Bun.write(filePath, content);
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["format", "--write", filePath],
			this.#cwd,
		);
		return result.exitCode === 0 ? await Bun.file(filePath).text() : content;
	}

	async lint(filePath: string, signal?: AbortSignal): Promise<Diagnostic[]> {
		const result = await runLinterCli(
			this.#config.resolvedCommand ?? "biome",
			["lint", "--reporter=json", filePath],
			this.#cwd,
			signal,
		);
		// Biome exits non-zero when diagnostics are found, so only an empty
		// stdout signals an actual run failure (missing binary, CLI error).
		if (result.exitCode !== 0 && result.stdout.trim().length === 0) {
			warnBiomeOnce(`run:${this.#cwd}`, "Biome lint failed; reporting no diagnostics", {
				cwd: this.#cwd,
				stderr: result.stderr.slice(0, 500),
			});
			return [];
		}
		return this.#parseJsonOutput(result.stdout, filePath);
	}

	#parseJsonOutput(jsonOutput: string, targetFile: string): Diagnostic[] {
		let parsed: { diagnostics?: BiomeDiagnostic[] };
		try {
			parsed = JSON.parse(jsonOutput);
		} catch {
			warnBiomeOnce(`parse:${this.#cwd}`, "Failed to parse Biome JSON output; reporting no diagnostics", {
				cwd: this.#cwd,
				file: targetFile,
			});
			return [];
		}

		const emitted = parsed.diagnostics ?? [];
		const target = path.resolve(targetFile);
		const diagnostics: Diagnostic[] = [];
		// Biome's JSON reporter is experimental and may reshape its output in
		// patch releases. Track whether any diagnostic carried a usable location
		// so a schema drift surfaces as a warning instead of a silent empty list.
		let sawUsableLocation = false;
		for (const diag of emitted) {
			const location = diag.location;
			if (!location?.path) continue;
			sawUsableLocation = true;
			if (path.resolve(this.#cwd, location.path) !== target) continue;

			// Biome positions are 1-indexed; LSP ranges are 0-indexed.
			const start = location.start;
			const end = location.end ?? start;
			const startLine = start?.line ?? 1;
			const startColumn = start?.column ?? 1;
			diagnostics.push({
				range: {
					start: { line: startLine - 1, character: startColumn - 1 },
					end: { line: (end?.line ?? startLine) - 1, character: (end?.column ?? startColumn) - 1 },
				},
				severity: Object.hasOwn(SEVERITIES, diag.severity) ? SEVERITIES[diag.severity] : 2,
				message: diag.message,
				source: "biome",
				code: diag.category,
			});
		}

		if (emitted.length > 0 && !sawUsableLocation) {
			warnBiomeOnce(
				`schema:${this.#cwd}`,
				"Biome diagnostics had no recognizable location; reporter schema may have changed",
				{ cwd: this.#cwd, file: targetFile, count: emitted.length },
			);
		}
		return diagnostics;
	}
}

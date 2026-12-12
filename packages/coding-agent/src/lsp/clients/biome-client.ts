import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { Diagnostic, DiagnosticSeverity, LinterClient, ServerConfig } from "../types";
import { BiomeCleanupError, runBiome } from "./biome-process";
import { disposeBiomeScans, nextBiomeRequest, scheduleBiomeScan } from "./biome-scheduler";

export const BIOME_ROOT_MARKERS = ["biome.json", "biome.jsonc"] as const;

/** The executable, arguments and project directory of the client a lint runs for. */
export interface BiomeLintClient {
	readonly command: string;
	readonly args: string[];
	readonly cwd: string;
}

/** Runs a lint for `client` on the thread whose scheduler bounds the process's native scans. */
export type BiomeLintRoute = (client: BiomeLintClient, filePath: string, signal: AbortSignal) => Promise<Diagnostic[]>;

let lintRoute: BiomeLintRoute | undefined;

/**
 * Send every lint of this thread's clients through `route`. Each thread loads
 * its own scheduler, so a subagent worker routes its lints to the main
 * thread's, which serves the whole process.
 */
export function setBiomeLintRoute(route: BiomeLintRoute): void {
	lintRoute = route;
}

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

async function snapshotState(target: string): Promise<string> {
	return String(Bun.hash(await Bun.file(target).arrayBuffer()));
}

function parseSeverity(severity: string): DiagnosticSeverity | undefined {
	switch (severity) {
		case "fatal":
		case "error":
			return 1;
		case "warning":
			return 2;
		case "information":
		case "info":
			return 3;
		case "hint":
			return 4;
		default:
			return undefined;
	}
}

function reportError(message: string, stderr = ""): Error {
	const detail = stderr.trim().replace(/\s+/g, " ").slice(0, 1_000);
	return new Error(`Biome diagnostics incomplete: ${message}${detail ? ` (${detail})` : ""}`);
}

function position(value: unknown): { line: number; character: number } | undefined {
	if (
		!isRecord(value) ||
		typeof value.line !== "number" ||
		typeof value.column !== "number" ||
		!Number.isInteger(value.line) ||
		!Number.isInteger(value.column) ||
		value.line < 1 ||
		value.column < 1
	)
		return undefined;
	return { line: value.line - 1, character: value.column - 1 };
}

/** The native CLI preserves configured project/type rules and plugins. */
export class BiomeClient implements LinterClient {
	static create(config: ServerConfig, cwd: string): LinterClient {
		return new BiomeClient(config, cwd);
	}

	readonly #lifetime = new AbortController();
	/** Formatting runs and routed lints, which `dispose` joins. */
	readonly #pending = new Set<Promise<unknown>>();
	readonly #command: string;
	readonly #args: string[];
	readonly #identity: string;

	constructor(
		config: Pick<ServerConfig, "command" | "resolvedCommand" | "args"> & Partial<ServerConfig>,
		private readonly cwd: string,
	) {
		this.#command = config.resolvedCommand ?? config.command;
		this.#args = (config.args ?? []).filter(arg => arg !== "lsp-proxy");
		this.#identity = JSON.stringify([cwd, this.#command, this.#args]);
	}

	format(filePath: string, content: string, signal?: AbortSignal): Promise<string> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		return this.#join(this.#format(filePath, content, combined));
	}

	#join<T>(pending: Promise<T>): Promise<T> {
		this.#pending.add(pending);
		const forget = () => this.#pending.delete(pending);
		void pending.then(forget, forget);
		return pending;
	}

	async #format(filePath: string, content: string, signal: AbortSignal): Promise<string> {
		signal.throwIfAborted();
		await Bun.write(filePath, content);
		try {
			const result = await runBiome(["format", "--write", ...this.#args, filePath], this.cwd, this.#command, signal);
			return result.ok ? await Bun.file(filePath).text() : content;
		} catch (error) {
			if (signal.aborted || error instanceof BiomeCleanupError) throw error;
			return content;
		}
	}

	async lint(filePath: string, signal?: AbortSignal): Promise<Diagnostic[]> {
		const combined = signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal;
		combined.throwIfAborted();
		if (lintRoute) {
			// The route carries the lifetime signal, so disposal cancels the request there.
			return this.#join(lintRoute({ command: this.#command, args: this.#args, cwd: this.cwd }, filePath, combined));
		}
		// Numbered before the reads below, which can finish after a later request's.
		const request = nextBiomeRequest();
		const resolvedCwd = await fs.realpath(this.cwd).catch(() => path.resolve(this.cwd));
		const target = await fs.realpath(path.resolve(resolvedCwd, filePath));
		if (!(await fs.stat(target)).isFile()) throw reportError("target is not a regular file");
		const state = await snapshotState(target);
		combined.throwIfAborted();
		return scheduleBiomeScan(
			this,
			request,
			target,
			state,
			this.#identity,
			async scanSignal => {
				if ((await snapshotState(target)) !== state) {
					throw reportError("cancelled: target was superseded before analysis");
				}
				// `--no-errors-on-unmatched` keeps a target that configuration leaves unprocessed from failing.
				// `--verbose` makes Biome report why it did not process a target, so the report can be classified.
				const result = await runBiome(
					["lint", "--reporter=json", "--no-errors-on-unmatched", "--verbose", ...this.#args, target],
					this.cwd,
					this.#command,
					scanSignal,
				);
				if (result.exitCode !== 0 && result.exitCode !== 1) {
					throw reportError(`command exited with code ${result.exitCode}`, result.stderr);
				}
				const diagnostics = this.#parseJsonOutput(result.stdout, target, resolvedCwd, result.stderr);
				if (result.exitCode === 1 && diagnostics.length === 0) {
					throw reportError("command failed without target lint findings", result.stderr);
				}
				if ((await snapshotState(target)) !== state) {
					throw reportError("cancelled: target changed during analysis");
				}
				return diagnostics;
			},
			combined,
		);
	}

	#parseJsonOutput(output: string, target: string, resolvedCwd: string, stderr: string): Diagnostic[] {
		let parsed: unknown;
		try {
			parsed = JSON.parse(output);
		} catch {
			throw reportError(output.trim() ? "malformed JSON report" : "no JSON report", stderr);
		}
		if (!isRecord(parsed) || !Array.isArray(parsed.diagnostics))
			throw reportError("missing diagnostics array", stderr);
		const diagnostics: Diagnostic[] = [];
		const summary = parsed.summary;
		const unprocessed = isRecord(summary) && summary.changed === 0 && summary.unchanged === 0;
		let protectedNotes = 0;
		for (const entry of parsed.diagnostics) {
			if (!isRecord(entry) || typeof entry.message !== "string" || typeof entry.severity !== "string") {
				throw reportError("unusable diagnostic in JSON report", stderr);
			}
			const location = entry.location;
			if (!isRecord(location) || typeof location.path !== "string" || !location.path) {
				throw reportError(`diagnostic without a target location: ${entry.message}`, stderr);
			}
			if (path.resolve(resolvedCwd, location.path) !== target) continue;
			if (entry.category === "files/missingHandler") {
				throw reportError(`unsupported file type: ${entry.message}`, stderr);
			}
			if (
				entry.category === "project" &&
				parseSeverity(entry.severity) === 3 &&
				unprocessed &&
				isRecord(location.start) &&
				location.start.line === 0 &&
				location.start.column === 0 &&
				isRecord(location.end) &&
				location.end.line === 0 &&
				location.end.column === 0
			) {
				// Biome's protected-file note has no span and leaves the target unprocessed: alone, an empty report.
				protectedNotes++;
				continue;
			}
			const start = position(location.start);
			const end = location.end === undefined ? start : position(location.end);
			if (!start || !end || end.line < start.line || (end.line === start.line && end.character < start.character)) {
				throw reportError("unusable diagnostic location in JSON report", stderr);
			}
			const severity = parseSeverity(entry.severity);
			if (severity === undefined) {
				throw reportError(`unrecognized diagnostic severity: ${entry.severity}`, stderr);
			}
			diagnostics.push({
				range: { start, end },
				severity,
				message: entry.message,
				source: "biome",
				code: typeof entry.category === "string" ? entry.category : undefined,
			});
		}
		if (parsed.diagnostics.length > protectedNotes && diagnostics.length === 0) {
			throw reportError("report has no diagnostics attributable to the requested target", stderr);
		}
		return diagnostics;
	}

	async dispose(): Promise<void> {
		const scans = disposeBiomeScans(this);
		this.#lifetime.abort(new Error("Biome client disposed"));
		await Promise.all([scans, Promise.allSettled(this.#pending)]);
	}
}

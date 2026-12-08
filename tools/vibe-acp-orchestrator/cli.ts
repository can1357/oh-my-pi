#!/usr/bin/env bun
/**
 * Runs one scoped prompt through the official Mistral Vibe ACP agent
 * (`vibe-acp`) and prints one JSON result line on stdout.
 *
 * Credentials are the caller's business: launch this under a wrapper that has
 * already prepared the environment. The runner passes that environment to
 * `vibe-acp` unchanged and never reads, resolves, or prints credentials.
 *
 * Usage:
 *   <credential-wrapper> bun tools/vibe-acp-orchestrator/cli.ts \
 *     --allowed-root <dir> [--cwd <dir>] (--prompt <text> | --prompt-file <file|->) \
 *     [--agent <path/to/vibe-acp>] [--model <name>|--keep-model] [--allow-write] \
 *     [--timeout-ms <n>] [--verbose]
 *
 * Exit codes: 0 end_turn, 1 run failed, 2 usage error, 124 timed out, 130 interrupted.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_MODEL } from "./src/policy";
import { spawnAgent } from "./src/process";
import { briefLine, errorLine } from "./src/redact";
import { resolveSessionRoot } from "./src/scope";
import { runSession } from "./src/session";

const AGENT_BASENAME = "vibe-acp";
const DEFAULT_TIMEOUT_MS = 600_000;
/** Upper bound on prompt bytes, from a file or stdin. */
const MAX_PROMPT_BYTES = 256 * 1024;

class UsageError extends Error {}

interface CliOptions {
	agent: string;
	cwd: string;
	allowedRoot: string;
	prompt: string;
	model?: string;
	allowWrite: boolean;
	timeoutMs: number;
	verbose: boolean;
}

async function parseCli(argv: string[]): Promise<CliOptions> {
	const { values } = parseArgs({
		args: argv,
		strict: true,
		allowPositionals: false,
		options: {
			agent: { type: "string" },
			cwd: { type: "string" },
			"allowed-root": { type: "string" },
			prompt: { type: "string" },
			"prompt-file": { type: "string" },
			model: { type: "string" },
			"keep-model": { type: "boolean", default: false },
			"allow-write": { type: "boolean", default: false },
			"timeout-ms": { type: "string" },
			verbose: { type: "boolean", default: false },
		},
	});
	if (!values["allowed-root"]) throw new UsageError("--allowed-root is required");
	if ((values.prompt === undefined) === (values["prompt-file"] === undefined)) {
		throw new UsageError("pass exactly one of --prompt or --prompt-file");
	}
	if (values["keep-model"] && values.model !== undefined) throw new UsageError("--model and --keep-model conflict");
	const timeoutMs = values["timeout-ms"] === undefined ? DEFAULT_TIMEOUT_MS : Number(values["timeout-ms"]);
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new UsageError("--timeout-ms must be a positive integer");
	const agent = values.agent ?? Bun.which(AGENT_BASENAME);
	if (!agent) throw new UsageError(`${AGENT_BASENAME} not found on PATH; pass --agent`);
	if (path.basename(agent) !== AGENT_BASENAME)
		throw new UsageError(`--agent must name the ${AGENT_BASENAME} executable`);
	const prompt = values.prompt ?? (await readPrompt(values["prompt-file"] ?? "-"));
	if (prompt.trim() === "") throw new UsageError("prompt is empty");
	if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new UsageError(`prompt exceeds ${MAX_PROMPT_BYTES} bytes`);
	return {
		agent: path.resolve(agent),
		cwd: path.resolve(values.cwd ?? process.cwd()),
		allowedRoot: path.resolve(values["allowed-root"]),
		prompt,
		model: values["keep-model"] ? undefined : (values.model ?? DEFAULT_MODEL),
		allowWrite: values["allow-write"],
		timeoutMs,
		verbose: values.verbose,
	};
}

/** Reads at most MAX_PROMPT_BYTES + 1 bytes so an oversized input fails without buffering it whole. */
async function readPrompt(source: string): Promise<string> {
	const stream = source === "-" ? Bun.stdin.stream() : Bun.file(source).stream();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of stream) {
		chunks.push(chunk);
		size += chunk.byteLength;
		if (size > MAX_PROMPT_BYTES) throw new UsageError(`prompt exceeds ${MAX_PROMPT_BYTES} bytes`);
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<number> {
	let options: CliOptions;
	let root: string;
	try {
		options = await parseCli(argv);
		await fs.access(options.agent, fs.constants.X_OK);
		root = await resolveSessionRoot(options.cwd, options.allowedRoot);
	} catch (error) {
		process.stderr.write(`error: ${errorLine(error)}\n`);
		return 2;
	}
	const status = options.verbose ? (line: string) => process.stderr.write(`[vibe-acp] ${line}\n`) : undefined;
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new Error(`timed out after ${options.timeoutMs} ms`)),
		options.timeoutMs,
	);
	let interrupted = false;
	const interrupt = () => {
		interrupted = true;
		controller.abort(new Error("interrupted"));
	};
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);

	const agent = spawnAgent([options.agent], { cwd: root });
	status?.(`spawned ${AGENT_BASENAME} pid=${agent.pid}`);
	// An agent that dies mid-run ends its stdout, which closes the connection and fails the pending request.
	const result = await runSession(agent.stream, {
		root,
		prompt: options.prompt,
		model: options.model,
		allowWrite: options.allowWrite,
		signal: controller.signal,
		status,
	});
	clearTimeout(timer);
	await agent.terminate();
	process.off("SIGINT", interrupt);
	process.off("SIGTERM", interrupt);
	const exitCode = await agent.exited;

	process.stdout.write(`${JSON.stringify({ ...result, agentExitCode: exitCode })}\n`);
	if (!result.ok) {
		process.stderr.write(`error: ${result.error ?? `stop reason ${result.stopReason ?? "unknown"}`}\n`);
		const tail = agent.stderrTail().trim().split("\n").at(-1);
		if (options.verbose && tail) status?.(`agent stderr: ${briefLine(tail)}`);
	}
	if (interrupted) return 130;
	if (result.timedOut) return 124;
	return result.ok ? 0 : 1;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const SCHEMA = JSON.stringify({ type: "object", properties: { answer: { type: "string" } }, required: ["answer"] });

function sse(...chunks: unknown[]): Response {
	const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** A loopback OpenAI-compatible provider whose only turn calls `yield`. */
function yieldingProvider(data: unknown) {
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			requests.push(await request.text());
			const call = {
				index: 0,
				id: "call_1",
				type: "function",
				function: { name: "yield", arguments: JSON.stringify({ data }) },
			};
			const chunk = (delta: unknown, finish: string | null) => ({
				id: "chunk",
				object: "chat.completion.chunk",
				created: 1,
				model: "loopback-model",
				choices: [{ index: 0, delta, finish_reason: finish }],
			});
			return sse(
				chunk({ role: "assistant", content: "prose that must not reach stdout", tool_calls: [call] }, null),
				chunk({}, "tool_calls"),
			);
		},
	});
	return { server, requests };
}

interface CliLaunch {
	/** Directory the process starts in; defaults to the temp root. */
	cwd?: string;
	/** Text piped to stdin; without it stdin is closed. */
	stdin?: string;
}

function runCli(temp: TempDir, baseUrl: URL | undefined, ...args: string[]) {
	return runCliWith(temp, baseUrl, {}, ...args);
}

async function runCliWith(temp: TempDir, baseUrl: URL | undefined, launch: CliLaunch, ...args: string[]) {
	const home = temp.join("home");
	const agent = path.join(home, ".omp", "agent");
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				loopback: {
					baseUrl: `${baseUrl?.origin ?? "http://127.0.0.1:9"}/v1`,
					api: "openai-completions",
					auth: "none",
					models: [
						{
							id: "loopback-model",
							name: "loopback-model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 131072,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			modelRoles: { default: "loopback/loopback-model" },
			retry: { enabled: false },
			compaction: { enabled: false },
		}),
	);
	const proc = Bun.spawn(
		[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "--no-tools", ...args],
		{
			cwd: launch.cwd ?? temp.path(),
			env: {
				PATH: Bun.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: Bun.env.TMPDIR,
				NO_COLOR: "1",
				PI_TEST_RUNTIME: "1",
			},
			stdin: launch.stdin === undefined ? "ignore" : new Blob([launch.stdin]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("omp -p --no-tools --output-schema", () => {
	test("prints the schema-validated JSON and nothing else", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-");
		const { server, requests } = yieldingProvider({ answer: "42" });
		try {
			const result = await runCli(temp, server.url, "-p", "--output-schema", SCHEMA, "Answer in JSON.");
			expect(result).toMatchObject({ exitCode: 0, stdout: '{"answer":"42"}\n' });
			// `--no-tools` leaves the model exactly one tool: the one that returns the result.
			const sent: { tools?: { function: { name: string } }[] } = JSON.parse(requests[0]);
			expect(sent.tools?.map(tool => tool.function.name)).toEqual(["yield"]);
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("fails a result that never fits the schema with exit status 4 unless --output-schema-mode permissive", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-strict-");
		const { server } = yieldingProvider({ other: 1 });
		try {
			const strict = await runCli(temp, server.url, "-p", "--output-schema", SCHEMA, "Answer in JSON.");
			expect(strict).toMatchObject({ exitCode: 4, stdout: "" });
			expect(strict.stderr).toContain("does not match schema");
			const permissive = await runCli(
				temp,
				server.url,
				"-p",
				"--output-schema",
				SCHEMA,
				"--output-schema-mode",
				"permissive",
				"Answer in JSON.",
			);
			expect(permissive, permissive.stderr).toMatchObject({ exitCode: 0, stdout: '{"other":1}\n' });
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("rejects a schema file that does not exist with exit status 2 before any request", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-usage-");
		const result = await runCli(temp, undefined, "-p", "--output-schema", temp.join("missing.json"), "hi");
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain("--output-schema: cannot read");
		expect(result.stdout).toBe("");
	}, 60_000);
	test("reads a relative schema path from the launch directory even when --cwd moves the run", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-cwd-");
		await Bun.write(temp.join("schema.json"), SCHEMA);
		await Bun.write(temp.join("work", "keep"), "");
		const { server } = yieldingProvider({ answer: "42" });
		try {
			const result = await runCli(
				temp,
				server.url,
				"--cwd",
				temp.join("work"),
				"-p",
				"--output-schema",
				"schema.json",
				"Answer in JSON.",
			);
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: '{"answer":"42"}\n' });
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("rejects a schema with an unresolvable $ref with exit status 2", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-ref-");
		const result = await runCli(
			temp,
			undefined,
			"-p",
			"--output-schema",
			'{"type":"object","properties":{"a":{"$ref":"#/$defs/missing"}}}',
			"hi",
		);
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain("$ref");
		expect(result.stdout).toBe("");
	}, 60_000);

	test("accepts a piped-stdin launch without -p: stdin makes the run headless", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-stdin-");
		const { server } = yieldingProvider({ answer: "42" });
		try {
			const result = await runCliWith(temp, server.url, { stdin: "Answer in JSON." }, "--output-schema", SCHEMA);
			expect(result, result.stderr).toMatchObject({ exitCode: 0, stdout: '{"answer":"42"}\n' });
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("accepts --mode json without -p and delivers the result in the yield event", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-json-");
		const { server } = yieldingProvider({ answer: "42" });
		try {
			const result = await runCli(temp, server.url, "--mode", "json", "--output-schema", SCHEMA, "Answer in JSON.");
			expect(result, result.stderr).toMatchObject({ exitCode: 0 });
			expect(result.stdout).toContain('"toolName":"yield"');
			expect(result.stdout).toContain('"data":{"answer":"42"}');
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("refuses --mode acp with exit status 2", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-acp-");
		const result = await runCli(temp, undefined, "--mode", "acp", "--output-schema", SCHEMA);
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toContain("--output-schema requires a headless run");
		expect(result.stdout).toBe("");
	}, 60_000);

	test("rejects a bad schema with a fork argument before the fork writes a session", async () => {
		using temp = TempDir.createSync("omp-output-schema-e2e-fork-");
		const sessions = temp.join("sessions");
		const source = path.join(sessions, "src.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "schema-src",
			cwd: temp.path(),
			timestamp: new Date().toISOString(),
		};
		await Bun.write(source, `${JSON.stringify(header)}\n`);
		const result = await runCli(
			temp,
			undefined,
			"--session-dir",
			sessions,
			"--fork",
			source,
			"-p",
			"--output-schema",
			'{"type":"nonsense"}',
			"hi",
		);
		expect(result.exitCode, result.stderr).toBe(2);
		expect(result.stderr).toContain("--output-schema: invalid output schema");
		expect(fs.readdirSync(sessions)).toEqual(["src.jsonl"]);
	}, 60_000);
});

/**
 * ACP stdout-hygiene smoke: `omp acp` owns stdout for JSON-RPC, so the first stdout line after an
 * `initialize` frame must parse as the JSON-RPC response, and no JSON-RPC frame may leak to stderr.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..");
const cliEntry = path.join(repoRoot, "packages", "coding-agent", "src", "cli.ts");

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
});

async function readFirstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		if (buffer.includes("\n")) break;
	}
	return buffer.split("\n")[0];
}

describe("ACP stdout hygiene", () => {
	it("emits a JSON-RPC initialize response as the first bytes on stdout", async () => {
		const root = TempDir.createSync("@omp-acp-stdout-");
		// HOME stays untouched so Bun's transpile cache stays warm; XDG_* and PI_CODING_AGENT_DIR isolate state.
		const proc = Bun.spawn([process.execPath, cliEntry, "acp"], {
			cwd: repoRoot,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				...process.env,
				XDG_DATA_HOME: root.join("xdg"),
				XDG_CONFIG_HOME: root.join("xdg"),
				PI_CODING_AGENT_DIR: root.join("agent"),
				PI_NO_TITLE: "1",
				NO_COLOR: "1",
			},
		});
		cleanup = async () => {
			proc.kill("SIGKILL");
			await proc.exited;
			await root.remove();
		};
		const stderr = new Response(proc.stderr).text();
		proc.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: 1, clientCapabilities: { auth: { terminal: true } } },
			})}\n`,
		);
		proc.stdin.flush();

		const firstLine = await readFirstLine(proc.stdout);
		expect(firstLine[0]).toBe("{");
		const message = JSON.parse(firstLine);
		expect(message).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } });
		expect(message.error).toBeUndefined();
		expect(message.result.authMethods).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "agent" }),
				expect.objectContaining({ type: "terminal", id: "terminal" }),
			]),
		);

		proc.kill("SIGKILL");
		for (const line of (await stderr).split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("{")) continue;
			let parsed: { jsonrpc?: unknown } | undefined;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				continue;
			}
			expect(parsed?.jsonrpc, `JSON-RPC frame leaked to stderr: ${trimmed}`).toBeUndefined();
		}
	}, 60_000);
});

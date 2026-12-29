import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-root";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { removeWithRetries, spillFileName } from "@oh-my-pi/pi-utils";

describe("RPC bash", () => {
	let client: RpcClient;
	let directory: string;
	let command: string[];

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-bash-exclusion-"));
		command = [process.execPath, path.join(import.meta.dir, "fixtures", "bash-rpc-agent.ts")];
		client = new RpcClient({
			command,
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		await client.stop();
		await removeWithRetries(directory);
	});

	test("spills complete output only when it exceeds the inline budget", async () => {
		await client.start();
		const { sessionId } = await client.getState();
		const localRoot = resolveLocalRoot({ getSessionId: () => sessionId });
		const command = `awk 'BEGIN {for (i=1; i<=512; i++) printf "ROW%04d %091d\\n",i,0}'`;
		const zeroes = "0".repeat(91);
		const expected = Array.from({ length: 512 }, (_, i) => `ROW${String(i + 1).padStart(4, "0")} ${zeroes}\n`).join(
			"",
		);
		try {
			const inline = await client.bash(command);
			expect(inline).toMatchObject({ exitCode: 0, truncated: false, output: expected });
			expect(inline.artifactId).toBeUndefined();

			const spilled = await client.bash(`${command}; printf x`);
			expect(spilled).toMatchObject({ exitCode: 0, truncated: true, totalBytes: 51_201 });
			const { artifactId } = spilled;
			if (!artifactId) throw new Error("Truncated RPC bash result has no artifact ID");
			expect(await Bun.file(path.join(localRoot, spillFileName(artifactId))).text()).toBe(`${expected}x`);
		} finally {
			await removeWithRetries(localRoot);
		}
	}, 30_000);

	test("returns and records excluded output but keeps it out of model context", async () => {
		await client.start();
		expect((await client.bash("printf shared-marker")).output).toBe("shared-marker");
		expect((await client.bash("printf private-marker", { excludeFromContext: true })).output).toBe("private-marker");

		const messages = await client.getMessages();
		const executions = messages.filter(message => message.role === "bashExecution");
		expect(executions.map(message => message.output)).toEqual(["shared-marker", "private-marker"]);
		const modelContext = JSON.stringify(convertToLlm(messages));
		expect(modelContext).toContain("shared-marker");
		expect(modelContext).not.toContain("private-marker");
	}, 30_000);

	test("rejects a non-boolean exclusion before running the command", async () => {
		await client.start();
		const failure = await client
			.bash("printf leaked > refused.txt", { excludeFromContext: "true" as unknown as boolean })
			.catch((error: unknown) => error);
		expect(String(failure)).toContain("excludeFromContext must be a boolean");
		expect(await Bun.file(path.join(directory, "refused.txt")).exists()).toBe(false);
		expect(await client.getMessages()).toEqual([]);
	}, 30_000);

	test("refuses exclusion after restarting against a runtime that does not advertise it", async () => {
		await client.start();
		await client.bash("printf first-runtime", { excludeFromContext: true });
		await client.stop();
		command[1] = path.join(import.meta.dir, "fixtures", "mock-rpc-agent.ts");
		await client.start();
		await expect(client.bash("printf private", { excludeFromContext: true })).rejects.toThrow(
			"RPC runtime does not support bash context exclusion",
		);
	}, 30_000);
});

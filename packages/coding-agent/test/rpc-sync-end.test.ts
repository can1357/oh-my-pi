import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

let client: RpcClient | undefined;
let directory: string | undefined;

afterEach(async () => {
	await client?.stop();
	client = undefined;
	if (directory) await removeWithRetries(directory);
	directory = undefined;
});

const texts = (messages: AgentMessage[]) => JSON.stringify(messages);

async function until(check: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!(await check())) {
		if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
		await Bun.sleep(20);
	}
}

it("leaves a reply under advisor review out of get_messages until the review decides", async () => {
	directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-sync-end-"));
	client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "sync-end-rpc-agent.ts")],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", SYNC_END_REVIEW_MS: "1500" },
	});
	await client.start();
	const rpc = client;

	await rpc.prompt("answer");
	await until(() => rpc.getStderr().includes("SYNC_END_REVIEWING"), "review never started");
	const during = await rpc.getMessages();
	expect(texts(during)).toContain("answer");
	expect(texts(during)).not.toContain("HELD_TEXT");

	// The review adds no note: the reply shows as written, and get_messages has it.
	await until(async () => texts(await rpc.getMessages()).includes("HELD_TEXT"), "reply never shown");
}, 30_000);

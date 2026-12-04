import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("RPC new_session whose memory context reset fails", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start(): Promise<RpcClient> {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-new-session-failure-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "new-session-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		await client.start();
		return client;
	}

	/** Starts a session with one answered prompt, then a new session; `fail` arms the failing prompt rebuild first. */
	async function newSessionAfterAPrompt(rpc: RpcClient, fail: boolean) {
		await rpc.promptAndWait("first");
		const sessionBefore = (await rpc.getState()).sessionId;
		// With Mnemopi, the new session's memory context reset rebuilds the system prompt before the session takes
		// the agent's events back: that is the rebuild armed to fail.
		if (fail) await rpc.promptAndWait("/newsessiontest-fail-next-prompt");
		const change = await rpc.newSession().then(
			value => ({ value }),
			(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
		);
		return { sessionBefore, change };
	}

	/** Sends a prompt; returns its event types, whether a reply came, and the prompt results reported meanwhile. */
	async function promptAndRecord(rpc: RpcClient, text: string) {
		const statuses: string[] = [];
		const unsubscribe = rpc.onPromptResult(result => statuses.push(result.status));
		try {
			const events = await rpc.promptAndWait(text);
			const replied = events.some(event => event.type === "message_end" && event.message.role === "assistant");
			return { types: events.map(event => event.type), replied, statuses };
		} finally {
			unsubscribe();
		}
	}

	test("the next prompt is answered in the new session", async () => {
		const rpc = await start();
		await newSessionAfterAPrompt(rpc, true);
		const second = await promptAndRecord(rpc, "second");
		expect(second.statuses).toEqual(["completed"]);
		expect(second.types).toEqual(expect.arrayContaining(["agent_start", "agent_end"]));
		expect(second.replied).toBe(true);
		// The new session's transcript records the prompt.
		expect((await rpc.getBranchMessages()).map(message => message.text)).toEqual(["second"]);
	}, 30_000);

	test("new_session reports the new session it started, and get_state shows it", async () => {
		const rpc = await start();
		const { sessionBefore, change } = await newSessionAfterAPrompt(rpc, true);
		expect(change).toEqual({ value: { cancelled: false } });
		const state = await rpc.getState();
		expect(state.sessionId).not.toBe(sessionBefore);
		expect(state).toMatchObject({ isStreaming: false, isSettled: true });
	}, 30_000);

	test("an error escaping after commit and before the ordinary reconnect still reports the error and keeps answering", async () => {
		const rpc = await start();
		await rpc.promptAndWait("first");
		const sessionBefore = (await rpc.getState()).sessionId;
		// PromptScheduler.reload() runs after sessionTransitioned = true and before the ordinary reconnect, so a
		// throwing listener escapes newSession() and relies on the finally recovery reconnect.
		await rpc.promptAndWait("/newsessiontest-fail-scheduled-reload");
		const change = await rpc.newSession().then(
			value => ({ value }),
			(error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
		);
		expect(change).toEqual({ error: "newsessiontest: scheduled prompts reload failed" });
		const state = await rpc.getState();
		expect(state.sessionId).not.toBe(sessionBefore);
		expect(state).toMatchObject({ isStreaming: false, isSettled: true });
		const second = await promptAndRecord(rpc, "second");
		expect(second.statuses).toEqual(["completed"]);
		expect(second.types).toEqual(expect.arrayContaining(["agent_start", "agent_end"]));
		expect(second.replied).toBe(true);
		expect((await rpc.getBranchMessages()).map(message => message.text)).toEqual(["second"]);
	}, 30_000);

	test("control: with no failure, new_session starts a new session that answers", async () => {
		const rpc = await start();
		const { sessionBefore, change } = await newSessionAfterAPrompt(rpc, false);
		expect(change).toEqual({ value: { cancelled: false } });
		expect((await rpc.getState()).sessionId).not.toBe(sessionBefore);
		const second = await promptAndRecord(rpc, "second");
		expect(second.statuses).toEqual(["completed"]);
		expect(second.types).toEqual(expect.arrayContaining(["agent_start", "agent_end"]));
		expect(second.replied).toBe(true);
		expect((await rpc.getBranchMessages()).map(message => message.text)).toEqual(["second"]);
	}, 30_000);
});

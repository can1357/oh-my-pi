import { afterEach, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RpcFrameDecoder, RpcFrameEncoder } from "../src/modes/rpc/rpc-frame";
import { RpcOutputWriter, streamDeltaOf } from "../src/modes/rpc/rpc-output";

afterEach(() => {
	mock.restore();
});

it("drains RPC command responses after stdin EOF while the real stdout pipe is backpressured", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../src/cli.ts"),
			"--mode",
			"rpc",
			"--no-extensions",
			"--no-skills",
			"--no-tools",
			"--no-session",
			"--provider",
			"anthropic",
			"--model",
			"claude-sonnet-4-5",
		],
		{
			cwd: import.meta.dir,
			env: { ...process.env, PI_NO_TITLE: "1" },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	const reader = child.stdout.getReader();
	const chunks: Uint8Array[] = [];
	try {
		const ready = await reader.read();
		if (ready.done) throw new Error(`RPC exited before ready: ${await stderr}`);
		chunks.push(ready.value);
		for (let id = 0; id < 128; id++) {
			child.stdin.write(`${JSON.stringify({ type: "get_state", id: `${id}:${"x".repeat(32768)}` })}\n`);
		}
		await child.stdin.flush();
		child.stdin.end();
		await Bun.sleep(300);
		while (true) {
			const next = await reader.read();
			if (next.done) break;
			chunks.push(next.value);
		}
		const output = Buffer.concat(chunks).toString();
		const replies: { id: string; type: string; success?: boolean }[] = output
			.trimEnd()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(replies.filter(reply => reply.type === "response").map(reply => reply.id.split(":")[0])).toEqual(
			Array.from({ length: 128 }, (_, id) => String(id)),
		);
		expect(await child.exited).toBe(0);
	} finally {
		reader.releaseLock();
		child.kill();
		await child.exited.catch(() => {});
		await stderr;
	}
}, 30_000);

it("delivers ordered v1 and chunked v2 frames through a slow sink before close completes", async () => {
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1024,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			void Bun.sleep(1).then(() => callback());
		},
	});
	const errors: Error[] = [];
	const writer = new RpcOutputWriter(sink, error => errors.push(error));
	const encoder = new RpcFrameEncoder();
	const expected: object[] = [{ type: "ready" }, { type: "response", command: "negotiate_protocol", success: true }];
	for (const frame of expected) writer.write(encoder.encodeFrames(frame));
	encoder.setProtocolVersion(2);
	for (let id = 0; id < 32; id++) {
		const frame = { type: "response", id, data: `${id}:${"🌍".repeat(id === 4 ? 300_000 : 8192)}` };
		expected.push(frame);
		writer.write(encoder.encodeFrames(frame));
	}
	const final = { type: "agent_end", messages: [] };
	expected.push(final);
	writer.write(encoder.encodeFrames(final));
	await writer.close();
	const decoder = new RpcFrameDecoder();
	const actual = Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => decoder.push(JSON.parse(line)))
		.filter(frame => frame !== undefined);
	expect(actual).toEqual(expected);
	expect(errors).toEqual([]);
});

it("merges streamed increments per block while the reader lags, keeping every other frame in order", async () => {
	const chunks: Buffer[] = [];
	// Every write reports backpressure and completes only after the synchronous event burst below.
	const sink = new Writable({
		highWaterMark: 1,
		write(chunk, _encoding, callback) {
			chunks.push(Buffer.from(chunk));
			queueMicrotask(() => callback());
		},
	});
	const writer = new RpcOutputWriter(sink, error => {
		throw error;
	});
	const encoder = new RpcFrameEncoder();
	const encode = (frame: object) => encoder.encodeFrames(frame);
	const output = (frame: object) => {
		const delta = streamDeltaOf(frame, encode);
		if (delta) writer.writeDelta(delta);
		else writer.write(encode(frame));
	};
	const update = (messageId: string, type: string, contentIndex: number, text: string, delta: string) => {
		const partial = { role: "assistant", content: [{ type: "text", text }] };
		return {
			type: "message_update",
			messageId,
			message: partial,
			assistantMessageEvent: { type, contentIndex, delta, partial },
		};
	};
	const subagentUpdate = (id: string, text: string, delta: string) => {
		const partial = { role: "assistant", content: [{ type: "text", text }] };
		return {
			type: "subagent_event",
			payload: {
				id,
				event: {
					type: "message_update",
					message: partial,
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial },
				},
			},
		};
	};

	output({ type: "ready" });
	let text = "";
	let sub = "";
	for (const char of "hello world") {
		text += char;
		sub += char.toUpperCase();
		output(update("m1", "text_delta", 0, text, char));
		output(subagentUpdate("a", sub, char.toUpperCase()));
	}
	output(update("m1", "thinking_delta", 1, text, "t"));
	output({ type: "tool_execution_start" });
	output(update("m1", "text_delta", 0, `${text}!`, "!"));
	await writer.close();

	const frames = Buffer.concat(chunks)
		.toString()
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(frames).toEqual([
		{ type: "ready" },
		update("m1", "text_delta", 0, "hello world", "hello world"),
		subagentUpdate("a", "HELLO WORLD", "HELLO WORLD"),
		update("m1", "thinking_delta", 1, "hello world", "t"),
		{ type: "tool_execution_start" },
		update("m1", "text_delta", 0, "hello world!", "!"),
	]);
});

it.each([
	["reader disconnect", "reader disconnected"],
	["spool exhaustion", "disk full"],
	["truncated spool", "RPC output spool ended before delivery completed"],
] as const)("reports %s without leaving spilled output", async (scenario, message) => {
	await using dir = await TempDir.create("@rpc-output-failure-");
	spyOn(TempDir, "createSync").mockReturnValue(dir);
	let release: (() => void) | undefined;
	const sink = new Writable({
		highWaterMark: 1,
		write(_chunk, _encoding, callback) {
			release = callback;
		},
	});
	if (scenario === "spool exhaustion") {
		spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error(message), { code: "ENOSPC" });
		});
	}
	const failures: string[] = [];
	const writer = new RpcOutputWriter(sink, error => failures.push(error.message));
	try {
		writer.write(["first\n", "pending\n"]);
		const closed = writer.close();
		if (scenario === "reader disconnect") sink.destroy(new Error(message));
		if (scenario === "truncated spool") {
			fs.truncateSync(dir.join("output"), 0);
			release?.();
		}
		await expect(closed).rejects.toThrow(message);
		expect(failures).toEqual([message]);
		expect(await Bun.file(dir.join("output")).exists()).toBe(false);
	} finally {
		sink.destroy();
	}
});

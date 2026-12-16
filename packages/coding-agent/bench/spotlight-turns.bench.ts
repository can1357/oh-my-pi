/** Run: bun packages/coding-agent/bench/spotlight-turns.bench.ts */
import {
	AGGRESSIVE_SHAKE_CONFIG,
	collectAllShakeRegions,
	type SessionEntry,
	type SessionMessageEntry,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { createInitialAssistantMessage } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import type { SpotlightRequest } from "../src/spotlight/client";
import { rankShakeRegionsWithSpotlight, type SpotlightRanker } from "../src/session/compaction/spotlight";

const tokenizer = new Tokenizer();
const body = "read   result\t \n".repeat(64);
const modes = ["auto", "turn", "region"] as const;

function branch(turns: number): SessionEntry[] {
	const entries: SessionEntry[] = [];
	const assistant = createInitialAssistantMessage("anthropic-messages", "anthropic", "bench");
	function append(message: SessionMessageEntry["message"]) {
		const id = String(entries.length);
		entries.push({
			type: "message",
			id,
			parentId: entries.at(-1)?.id ?? null,
			timestamp: new Date(0).toISOString(),
			message,
		});
	}
	for (let i = 0; i < turns; i++) {
		const id = `call-${i}`;
		append({ role: "user", content: `Inspect module ${i}`, timestamp: i });
		append({
			...assistant,
			content: [{ type: "toolCall", id, name: "read", arguments: { path: `src/${i}.ts` } }],
			stopReason: "toolUse",
		});
		append({
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: body }],
			isError: false,
			timestamp: i,
		});
		append({ ...assistant, content: [{ type: "text", text: `Checked module ${i}` }] });
	}
	return entries;
}

async function measure(turns: number, prefixTurns = 0) {
	const entries = branch(turns + prefixTurns);
	const boundaryIndex = prefixTurns * 4;
	const regions = collectAllShakeRegions(entries, tokenizer, {
		...AGGRESSIVE_SHAKE_CONFIG,
		keepBoundaryId: entries[boundaryIndex].id,
	}).filter(region => region.kind === "toolResult");
	if (regions.length !== turns || regions.some((region, i) => region.turnIndex !== prefixTurns + i + 1)) {
		throw new Error("Expected one result per active turn");
	}
	const scores = regions.map((_, i) => (i % 7) / 6);
	let request: SpotlightRequest;
	const client: SpotlightRanker = {
		async rank(req) {
			request = req;
			return { scores: { followup: scores, state: scores }, inputTokens: 0, costUsd: 0, ms: 0, requestId: null };
		},
	};
	console.log(
		`turns=${turns} prefixEntries=${boundaryIndex} entries=${entries.length} activeToolBytes=${turns * body.length}`,
	);
	for (const granularity of modes) {
		const options = { client, boundaryIndex, granularity };
		for (let i = 0; i < 3; i++) await rankShakeRegionsWithSpotlight(entries, regions, options);
		const samples: number[] = [];
		for (let i = 0; i < 7; i++) {
			const start = Bun.nanoseconds();
			await rankShakeRegionsWithSpotlight(entries, regions, options);
			samples.push((Bun.nanoseconds() - start) / 1e6);
		}
		samples.sort((a, b) => a - b);
		console.log(
			`${granularity} ms/rank median=${samples[3].toFixed(3)} range=${samples[0].toFixed(3)}..${samples[6].toFixed(3)}`,
		);
	}

	// Keep access instrumentation and serialization out of the timed calls.
	let toolReads = 0;
	let entryReads = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		const content = entry.message.content;
		Object.defineProperty(entry.message, "content", {
			get() {
				toolReads++;
				return content;
			},
		});
	}
	const counted = new Proxy(entries, {
		get(target, key, receiver) {
			if (typeof key === "string" && /^\d+$/.test(key)) entryReads++;
			return Reflect.get(target, key, receiver);
		},
	});
	for (const granularity of modes) {
		entryReads = toolReads = 0;
		const result = await rankShakeRegionsWithSpotlight(counted, regions, { client, boundaryIndex, granularity });
		const output = JSON.stringify([request!.items, request!.state, [...result.scores]]);
		console.log(
			`${granularity} entryReads=${entryReads} toolReads=${toolReads} outputBytes=${Buffer.byteLength(output)} hash=${Bun.hash(output).toString(16)}`,
		);
	}
}

for (const turns of [64, 256, 1024]) await measure(turns);
await measure(256, 1024);

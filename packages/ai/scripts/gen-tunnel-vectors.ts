/**
 * Writes the `omp-tunnel.v1` golden vectors to `test/fixtures/tunnel-vectors/`.
 *
 * The vectors are the cross-implementation contract: this package's tests and
 * the Stencil Cloud server's tests decode the same frames. Content is seeded,
 * so a rerun on the same zstd produces the same files; decoders must accept
 * the committed frames whatever encoder wrote them.
 *
 *   bun packages/ai/scripts/gen-tunnel-vectors.ts
 */
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
	encodeTunnelDelta,
	encodeTunnelFrame,
	TUNNEL_DEFAULT_MAX_FRAME,
	TUNNEL_SUBPROTOCOL,
	type TunnelAnchor,
	type TunnelFrame,
	type TunnelRequestHeader,
	tunnelBodySum,
	tunnelRequestFrames,
	tunnelResponseTail,
} from "../src/providers/delta-tunnel-frame";

const OUT_DIR = path.join(import.meta.dir, "../test/fixtures/tunnel-vectors");
const ENCODER = new TextEncoder();

let state = 0x2545f491;
function random(): number {
	state ^= state << 13;
	state ^= state >>> 17;
	state ^= state << 5;
	return (state >>> 0) / 0x1_0000_0000;
}
function between(low: number, high: number): number {
	return Math.floor(low + random() * (high - low));
}

const WORDS =
	"anchor body cache delta frame gateway header index journal kernel lane marker node offset payload queue request stream token upstream vector window zstd the of and to in is that for with as on by this be at from or an are not".split(
		" ",
	);
function prose(length: number): string {
	let text = "";
	while (text.length < length) {
		text += WORDS[between(0, WORDS.length)];
		text += random() < 0.12 ? ".\n" : " ";
	}
	return text.slice(0, length);
}
function randomBytes(length: number): Uint8Array {
	const bytes = new Uint8Array(length);
	for (let index = 0; index < length; index++) bytes[index] = between(0, 256);
	return bytes;
}
function opaque(length: number): string {
	return Buffer.from(randomBytes(Math.ceil((length * 3) / 4)))
		.toString("base64")
		.slice(0, length);
}

interface Block {
	type: string;
	[key: string]: unknown;
}
interface Message {
	role: "user" | "assistant";
	content: Block[];
}

const system = [{ type: "text", text: prose(2800) }];
const tools = Array.from({ length: 6 }, (_, index) => ({
	name: `tool_${index}`,
	description: prose(between(200, 700)),
	input_schema: {
		type: "object",
		properties: { path: { type: "string", description: prose(80) } },
		required: ["path"],
	},
}));

function assistantMessage(): Message {
	return {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: prose(between(200, 600)), signature: opaque(between(400, 700)) },
			{ type: "text", text: prose(between(80, 300)) },
			{
				type: "tool_use",
				id: `toolu_${opaque(20).replace(/[^A-Za-z0-9]/g, "A")}`,
				name: "tool_1",
				input: { path: `src/${prose(12).trim()}.ts` },
			},
		],
	};
}
function toolResult(call: Message, content: Block["content"]): Message {
	const use = call.content.find(block => block.type === "tool_use");
	return { role: "user", content: [{ type: "tool_result", tool_use_id: use?.id, content }] };
}

/** Marks the newest and the second-newest user message, as the Anthropic client does. */
function marked(messages: Message[]): Message[] {
	const out = messages.map(message => ({ role: message.role, content: message.content.map(block => ({ ...block })) }));
	const users = out.flatMap((message, index) => (message.role === "user" ? [index] : []));
	for (const index of users.slice(-2)) {
		const content = out[index].content;
		content[content.length - 1].cache_control = { type: "ephemeral" };
	}
	return out;
}
function requestBody(messages: Message[]): Uint8Array {
	return ENCODER.encode(
		JSON.stringify({ model: "claude-opus-5-5", messages, max_tokens: 32_000, system, tools, stream: true }),
	);
}

/** An Anthropic-shaped SSE reply carrying `message`. */
function sseResponse(message: Message): Uint8Array {
	const events: string[] = [];
	const event = (name: string, data: unknown) => events.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
	event("message_start", {
		type: "message_start",
		message: { id: `msg_${opaque(20)}`, role: "assistant", content: [] },
	});
	message.content.forEach((block, index) => {
		const text =
			typeof block.thinking === "string" ? block.thinking : typeof block.text === "string" ? block.text : "";
		event("content_block_start", { type: "content_block_start", index, content_block: { type: block.type } });
		for (let offset = 0; offset < text.length;) {
			const size = between(6, 30);
			event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { text: text.slice(offset, offset + size) },
			});
			offset += size;
		}
		if (typeof block.signature === "string") {
			event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { type: "signature_delta", signature: block.signature },
			});
		}
		if (block.type === "tool_use") {
			event("content_block_delta", {
				type: "content_block_delta",
				index,
				delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
			});
		}
		event("content_block_stop", { type: "content_block_stop", index });
	});
	event("message_stop", { type: "message_stop" });
	return ENCODER.encode(events.join(""));
}

const files = new Map<string, Uint8Array>();
function file(name: string, bytes: Uint8Array): string {
	files.set(name, bytes);
	return name;
}

interface VectorCase {
	name: string;
	description: string;
	max_frame: number;
	anchor: { seq: number; body: string; resp: string | null } | null;
	seq: number;
	header: TunnelRequestHeader;
	frames: string[];
	expect: { rebuilt: string } | { error: "bad_delta" | "base_unknown" };
}
const cases: VectorCase[] = [];

interface CaseInput {
	name: string;
	description: string;
	anchor?: TunnelAnchor;
	anchorFiles?: { body: string; resp: string | null };
	body: Uint8Array;
	bodyFile: string;
	maxFrame?: number;
	/** Rewrites the header after encoding, to build a frame the server must refuse. */
	tamper?: (header: Omit<TunnelRequestHeader, "plen">) => void;
	/** The anchor the decoder holds, when it differs from the one the frames were encoded against. */
	held?: { anchor: TunnelAnchor; files: { body: string; resp: string | null } };
	error?: "bad_delta" | "base_unknown";
}
function addCase(input: CaseInput): void {
	const seq = (input.anchor?.seq ?? 0) + 1;
	const maxFrame = input.maxFrame ?? TUNNEL_DEFAULT_MAX_FRAME;
	const { base, keep, payload } = encodeTunnelDelta(input.body, input.anchor);
	const header: Omit<TunnelRequestHeader, "plen"> = {
		path: "/v1/messages",
		h: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-session-id": "vector-session" },
		base,
		keep,
		len: input.body.length,
		sum: tunnelBodySum(input.body),
	};
	input.tamper?.(header);
	const frames = tunnelRequestFrames(seq, header, payload, maxFrame);
	const held =
		input.held ??
		(input.anchor && input.anchorFiles ? { anchor: input.anchor, files: input.anchorFiles } : undefined);
	cases.push({
		name: input.name,
		description: input.description,
		max_frame: maxFrame,
		anchor: held ? { seq: held.anchor.seq, ...held.files } : null,
		seq,
		header: { ...header, plen: payload.length },
		frames: frames.map((frame, index) => file(`${input.name}.frame-${index}.bin`, encodeTunnelFrame(frame))),
		expect: input.error ? { error: input.error } : { rebuilt: input.bodyFile },
	});
}

// A five-turn conversation is the anchor every delta case starts from.
const history: Message[] = [{ role: "user", content: [{ type: "text", text: prose(500) }] }];
for (let turn = 0; turn < 4; turn++) {
	const call = assistantMessage();
	history.push(call, toolResult(call, prose(between(1500, 4500))));
}
const reply = assistantMessage();
const replySse = sseResponse(reply);
const next = [...history, reply, toolResult(reply, prose(3000))];

const plainAnchor: TunnelAnchor = { seq: 5, body: requestBody(history), resp: tunnelResponseTail(replySse) };
const plainFiles = { body: file("turn5.body.bin", plainAnchor.body), resp: file("turn5.resp.bin", plainAnchor.resp) };
const markedAnchor: TunnelAnchor = { seq: 5, body: requestBody(marked(history)), resp: plainAnchor.resp };
const markedFiles = { body: file("turn5-marked.body.bin", markedAnchor.body), resp: plainFiles.resp };

addCase({
	name: "full",
	description: "First request on a socket: base 0, keep 0, no dictionary.",
	body: plainAnchor.body,
	bodyFile: plainFiles.body,
});

const appendBody = requestBody(next);
const appendFile = file("turn6.body.bin", appendBody);
addCase({
	name: "append",
	description:
		"One assistant turn and one tool result appended; the assistant content matches the response dictionary.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: appendBody,
	bodyFile: appendFile,
});

addCase({
	name: "no-response-dictionary",
	description: "Same append against an anchor whose turn did not complete: the dictionary is the anchor body alone.",
	anchor: { ...plainAnchor, resp: new Uint8Array(0) },
	anchorFiles: { body: plainFiles.body, resp: null },
	body: appendBody,
	bodyFile: appendFile,
});

const markedBody = requestBody(marked(next));
addCase({
	name: "marker-move",
	description:
		"cache_control leaves the two newest user messages of the anchor and lands on the two newest of the new body.",
	anchor: markedAnchor,
	anchorFiles: markedFiles,
	body: markedBody,
	bodyFile: file("turn6-marked.body.bin", markedBody),
});

const compacted = requestBody([
	{ role: "user", content: [{ type: "text", text: `<summary>${prose(1800)}</summary>` }] },
	...next.slice(-4),
]);
addCase({
	name: "compaction",
	description: "History replaced by a summary; only the last four messages, system and tools survive from the anchor.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: compacted,
	bodyFile: file("turn6-compacted.body.bin", compacted),
});

const image = Buffer.from(randomBytes(45_000)).toString("base64");
const imageMessages = [
	...history,
	reply,
	toolResult(reply, [
		{ type: "text", text: "screenshot" },
		{ type: "image", source: { type: "base64", media_type: "image/png", data: image } },
	]),
];
const imageBody = requestBody(imageMessages);
const imageFile = file("turn6-image.body.bin", imageBody);
addCase({
	name: "image",
	description:
		"A 60 KB incompressible image arrives; the payload spans REQ and several REQ_MORE frames at max_frame 16384.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: imageBody,
	bodyFile: imageFile,
	maxFrame: 16_384,
});

const imageReply = assistantMessage();
const imageSse = sseResponse(imageReply);
const imageAnchor: TunnelAnchor = { seq: 6, body: imageBody, resp: tunnelResponseTail(imageSse) };
const afterImage = requestBody([...imageMessages, imageReply, toolResult(imageReply, prose(1200))]);
addCase({
	name: "after-image",
	description: "The turn after the image: the image is reused from the anchor, not sent again.",
	anchor: imageAnchor,
	anchorFiles: { body: imageFile, resp: file("turn6-image.resp.bin", imageAnchor.resp) },
	body: afterImage,
	bodyFile: file("turn7-after-image.body.bin", afterImage),
});

const edited = next.map(message => ({ ...message }));
edited[0] = { role: "user", content: [{ type: "text", text: `${prose(200)} (edited) ${prose(250)}` }] };
const editedBody = requestBody(edited);
addCase({
	name: "edited-history",
	description:
		"The first user message changed, so keep is small and nearly the whole body is matched from the dictionary.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: editedBody,
	bodyFile: file("turn6-edited.body.bin", editedBody),
});

addCase({
	name: "empty-suffix",
	description: "The body equals the anchor body: keep == len and the payload is a zstd frame of zero bytes.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: plainAnchor.body,
	bodyFile: plainFiles.body,
});

const otherResp = tunnelResponseTail(sseResponse(assistantMessage()));
addCase({
	name: "bad-dictionary",
	description: "Frames encoded against a response the decoder does not hold: the content checksum (or sum) fails.",
	anchor: plainAnchor,
	held: {
		anchor: { ...plainAnchor, resp: otherResp },
		files: { body: plainFiles.body, resp: file("other.resp.bin", otherResp) },
	},
	body: appendBody,
	bodyFile: appendFile,
	error: "bad_delta",
});

addCase({
	name: "bad-sum",
	description: "A payload that decodes cleanly under a header whose sum belongs to another body.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: appendBody,
	bodyFile: appendFile,
	tamper: header => {
		header.sum = tunnelBodySum(plainAnchor.body);
	},
	error: "bad_delta",
});

addCase({
	name: "bad-keep",
	description: "keep points past the end of the anchor body.",
	anchor: plainAnchor,
	anchorFiles: plainFiles,
	body: appendBody,
	bodyFile: appendFile,
	tamper: header => {
		header.keep = plainAnchor.body.length + 1;
	},
	error: "bad_delta",
});

addCase({
	name: "base-unknown",
	description: "base names seq 4 while the decoder holds seq 5.",
	anchor: { ...plainAnchor, seq: 4 },
	held: { anchor: plainAnchor, files: plainFiles },
	body: appendBody,
	bodyFile: appendFile,
	error: "base_unknown",
});

// One response as a server sends it: RES_HEAD, the zstd stream cut at two flush points, RES_END.
const responseSeq = 6;
const compressor = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
const compressed: Uint8Array[] = [];
let pending: Buffer[] = [];
compressor.on("data", (chunk: Buffer) => pending.push(chunk));
async function flush(end: boolean): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (end) {
		// The frame's last block is emitted after the writable side finishes.
		compressor.once("end", resolve);
		compressor.end();
	} else compressor.flush(zlib.constants.ZSTD_e_flush, resolve);
	await promise;
	compressed.push(Buffer.concat(pending));
	pending = [];
}
const split = Math.floor(replySse.length / 2);
compressor.write(replySse.subarray(0, split));
await flush(false);
compressor.write(replySse.subarray(split));
await flush(true);
const responseFrames: TunnelFrame[] = [
	{ type: "res_head", lane: 0, seq: responseSeq, status: 200, h: { "content-type": "text/event-stream" } },
	...compressed.map((chunk): TunnelFrame => ({ type: "res_data", lane: 0, seq: responseSeq, chunk })),
	{ type: "res_end", lane: 0, seq: responseSeq, complete: true, bytes: replySse.length },
];

const control: Record<string, string> = {
	hello: file(
		"control.hello.bin",
		encodeTunnelFrame({
			type: "hello",
			lane: 0,
			seq: 0,
			hello: {
				v: 1,
				max_body: 16_777_216,
				max_frame: 262_144,
				idle_ms: 300_000,
				lifetime_ms: 3_600_000,
				anchors: true,
				lanes: 1,
			},
		}),
	),
	cancel: file("control.cancel.bin", encodeTunnelFrame({ type: "cancel", lane: 0, seq: 6 })),
	res_err: file(
		"control.res-err.bin",
		encodeTunnelFrame({ type: "res_err", lane: 0, seq: 6, code: "base_unknown", started: false }),
	),
	goaway: file("control.goaway.bin", encodeTunnelFrame({ type: "goaway", lane: 0, seq: 0, reason: "drain" })),
	anchor_drop: file("control.anchor-drop.bin", encodeTunnelFrame({ type: "anchor_drop", lane: 0, seq: 5 })),
};

const manifest = {
	protocol: TUNNEL_SUBPROTOCOL,
	note: "Each case: decode `frames` in order against `anchor` (files hold raw bytes); expect `rebuilt` bytes or `error`.",
	cases,
	response: {
		description: "A complete turn as sent by a server; RES_DATA chunks concatenate to one zstd frame of `body`.",
		seq: responseSeq,
		frames: responseFrames.map((frame, index) => file(`response.frame-${index}.bin`, encodeTunnelFrame(frame))),
		body: file("response.body.bin", replySse),
	},
	control,
};

for (const [name, bytes] of files) await Bun.write(path.join(OUT_DIR, name), bytes);
await Bun.write(path.join(OUT_DIR, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
console.log(`wrote ${files.size + 1} files to ${OUT_DIR}`);

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
	decodeTunnelDelta,
	decodeTunnelFrame,
	encodeTunnelDelta,
	encodeTunnelFrame,
	type TunnelAnchor,
	TunnelDeltaError,
	type TunnelFrame,
	TunnelProtocolError,
	type TunnelRequestHeader,
	tunnelBodySum,
	tunnelRequestFrames,
} from "@oh-my-pi/pi-ai/providers/delta-tunnel-frame";

const DIR = path.join(import.meta.dir, "fixtures/tunnel-vectors");

interface VectorCase {
	name: string;
	max_frame: number;
	anchor: { seq: number; body: string; resp: string | null } | null;
	seq: number;
	header: TunnelRequestHeader;
	frames: string[];
	expect: { rebuilt?: string; error?: string };
}
interface Manifest {
	protocol: string;
	cases: VectorCase[];
	response: { seq: number; frames: string[]; body: string };
	control: Record<string, string>;
}

const manifest = (await Bun.file(path.join(DIR, "manifest.json")).json()) as Manifest;
const read = async (name: string | null): Promise<Uint8Array> =>
	name === null ? new Uint8Array(0) : new Uint8Array(await Bun.file(path.join(DIR, name)).arrayBuffer());

async function loadCase(vector: VectorCase): Promise<{
	anchor: TunnelAnchor | undefined;
	header: TunnelRequestHeader;
	payload: Uint8Array;
	frameSizes: number[];
}> {
	const anchor = vector.anchor
		? { seq: vector.anchor.seq, body: await read(vector.anchor.body), resp: await read(vector.anchor.resp) }
		: undefined;
	const chunks: Uint8Array[] = [];
	const frameSizes: number[] = [];
	let header: TunnelRequestHeader | undefined;
	for (const name of vector.frames) {
		const bytes = await read(name);
		frameSizes.push(bytes.length);
		const frame = decodeTunnelFrame(bytes);
		expect(frame.seq).toBe(vector.seq);
		if (frame.type === "req") header = frame.header;
		else expect(frame.type).toBe("req_more");
		if (frame.type === "req" || frame.type === "req_more") chunks.push(frame.chunk);
	}
	if (!header) throw new Error(`${vector.name}: no REQ frame`);
	return { anchor, header, payload: Buffer.concat(chunks), frameSizes };
}

describe("omp-tunnel.v1 golden vectors", () => {
	it("covers the cases the server implementations agreed on", () => {
		expect(manifest.protocol).toBe("omp-tunnel.v1");
		expect(manifest.cases.map(vector => vector.name)).toEqual([
			"full",
			"append",
			"no-response-dictionary",
			"marker-move",
			"compaction",
			"image",
			"after-image",
			"edited-history",
			"empty-suffix",
			"bad-dictionary",
			"bad-sum",
			"bad-keep",
			"base-unknown",
		]);
	});

	for (const vector of manifest.cases) {
		it(`decodes ${vector.name}`, async () => {
			const { anchor, header, payload, frameSizes } = await loadCase(vector);
			expect(header).toEqual(vector.header);
			expect(payload.length).toBe(header.plen);
			for (const size of frameSizes) expect(size).toBeLessThanOrEqual(vector.max_frame);
			if (vector.expect.error !== undefined) {
				let code: string | undefined;
				try {
					decodeTunnelDelta(header, payload, anchor);
				} catch (error) {
					if (!(error instanceof TunnelDeltaError)) throw error;
					code = error.code;
				}
				expect(code).toBe(vector.expect.error);
				return;
			}
			const rebuilt = decodeTunnelDelta(header, payload, anchor);
			const expected = await read(vector.expect.rebuilt ?? null);
			expect(Buffer.from(rebuilt).equals(Buffer.from(expected))).toBe(true);
		});
	}

	it("sends only what the anchor lacks", async () => {
		const byName = new Map(manifest.cases.map(vector => [vector.name, vector]));
		const plen = (name: string) => byName.get(name)?.header.plen ?? Number.NaN;
		const len = (name: string) => byName.get(name)?.header.len ?? Number.NaN;
		// A moved cache marker, a compaction and an edit each cost a small fraction of the body.
		for (const name of ["append", "marker-move", "compaction", "edited-history"]) {
			expect(plen(name)).toBeLessThan(len(name) * 0.1);
		}
		// The response dictionary pays for the assistant turn the client echoes back.
		expect(plen("append")).toBeLessThan(plen("no-response-dictionary"));
		// The image costs its own bytes once and nothing on the next turn.
		expect(plen("image")).toBeGreaterThan(40_000);
		expect(plen("after-image")).toBeLessThan(2_000);
		expect(plen("empty-suffix")).toBeLessThan(32);
	});

	it("re-encodes every body into frames that decode to the same bytes", async () => {
		for (const vector of manifest.cases) {
			if (vector.expect.rebuilt === undefined) continue;
			const { anchor } = await loadCase(vector);
			const body = await read(vector.expect.rebuilt);
			const { base, keep, payload } = encodeTunnelDelta(body, anchor);
			const frames = tunnelRequestFrames(
				vector.seq,
				{ path: "/v1/messages", h: {}, base, keep, len: body.length, sum: tunnelBodySum(body) },
				payload,
				vector.max_frame,
			);
			const chunks: Uint8Array[] = [];
			let header: TunnelRequestHeader | undefined;
			for (const frame of frames) {
				const wire = encodeTunnelFrame(frame);
				expect(wire.length).toBeLessThanOrEqual(vector.max_frame);
				const decoded = decodeTunnelFrame(wire);
				if (decoded.type === "req") header = decoded.header;
				if (decoded.type === "req" || decoded.type === "req_more") chunks.push(decoded.chunk);
			}
			if (!header) throw new Error("no REQ frame");
			const rebuilt = decodeTunnelDelta(header, Buffer.concat(chunks), anchor);
			expect(Buffer.from(rebuilt).equals(Buffer.from(body))).toBe(true);
		}
	});

	it("decodes a server's response frames into the response body", async () => {
		const frames: TunnelFrame[] = [];
		for (const name of manifest.response.frames) frames.push(decodeTunnelFrame(await read(name)));
		expect(frames[0]).toEqual({
			type: "res_head",
			lane: 0,
			seq: manifest.response.seq,
			status: 200,
			h: { "content-type": "text/event-stream" },
		});
		const body = await read(manifest.response.body);
		expect(frames.at(-1)).toEqual({
			type: "res_end",
			lane: 0,
			seq: manifest.response.seq,
			complete: true,
			bytes: body.length,
		});
		const chunks = frames.flatMap(frame => (frame.type === "res_data" ? [frame.chunk] : []));
		expect(chunks.length).toBeGreaterThan(1);
		expect(zlib.zstdDecompressSync(Buffer.concat(chunks)).equals(Buffer.from(body))).toBe(true);
	});

	it("decodes the control frames", async () => {
		const control = async (name: string) => decodeTunnelFrame(await read(manifest.control[name]));
		expect(await control("hello")).toEqual({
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
		});
		expect(await control("cancel")).toEqual({ type: "cancel", lane: 0, seq: 6 });
		expect(await control("res_err")).toEqual({
			type: "res_err",
			lane: 0,
			seq: 6,
			code: "base_unknown",
			started: false,
			message: undefined,
		});
		expect(await control("goaway")).toEqual({ type: "goaway", lane: 0, seq: 0, reason: "drain" });
		expect(await control("anchor_drop")).toEqual({ type: "anchor_drop", lane: 0, seq: 5 });
	});

	it("refuses messages that are not v1 frames", () => {
		const bad: Uint8Array[] = [
			new Uint8Array(0),
			// Unknown type.
			Uint8Array.of(0x7f, 0, 1),
			// Lane 1.
			Uint8Array.of(0x03, 1, 1),
			// REQ whose header length runs past the frame.
			Uint8Array.of(0x01, 0, 1, 40, 0x7b),
			// A uvarint that never terminates.
			Uint8Array.of(0x03, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff),
		];
		for (const message of bad) expect(() => decodeTunnelFrame(message)).toThrow(TunnelProtocolError);
	});
});

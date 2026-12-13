import { describe, expect, it } from "bun:test";
import {
	generateRoomKey,
	generateWriteToken,
	importRoomKey,
	open,
	seal,
} from "@oh-my-pi/pi-coding-agent/collab/crypto";
import {
	type CollabFrame,
	DEFAULT_RELAY_URL,
	formatCollabLink,
	formatCollabWebLink,
	generateRoomId,
	packEnvelope,
	parseCollabLink,
	rewriteEnvelopePeer,
	unpackEnvelope,
} from "@oh-my-pi/pi-coding-agent/collab/protocol";

describe("collab crypto", () => {
	it("round-trips a frame through seal/open and rejects tampering or a different key", async () => {
		const key = await importRoomKey(generateRoomKey());
		const frame: CollabFrame = { t: "prompt", text: "check bun.lock — and ünïcode 🚀" };
		const sealed = await seal(key, frame);
		expect(await open(key, sealed)).toEqual(frame);
		await expect(open(await importRoomKey(generateRoomKey()), sealed)).rejects.toThrow();
		sealed[sealed.length - 1]! ^= 0xff;
		await expect(open(key, sealed)).rejects.toThrow();
	});
});

describe("collab link format", () => {
	const key = generateRoomKey();
	const keyText = Buffer.from(key).toString("base64url");
	const roomId = generateRoomId();

	function parsed(link: string) {
		const result = parseCollabLink(link);
		if ("error" in result) throw new Error(`${link}: ${result.error}`);
		return result;
	}

	it.each([
		[DEFAULT_RELAY_URL, `${roomId}.${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		["wss://relay.example.com:8443", "relay.example.com:8443/r/", `wss://relay.example.com:8443/r/${roomId}`],
		["ws://localhost:7475", "ws://localhost:7475/r/", `ws://localhost:7475/r/${roomId}`],
	])("formats %s links compactly and parses them back", (relay, prefix, wsUrl) => {
		const link = formatCollabLink(relay, roomId, key);
		expect(link.startsWith(prefix)).toBe(true);
		const result = parsed(link);
		expect(result.wsUrl).toBe(wsUrl);
		expect(result.roomId).toBe(roomId);
		expect(Buffer.from(result.key)).toEqual(Buffer.from(key));
	});

	it.each([
		[`https://relay.example.com/r/${roomId}#${keyText}`, `wss://relay.example.com/r/${roomId}`],
		[`${roomId}#${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		[`relay.example.com:8443/r/${roomId}#${keyText}`, `wss://relay.example.com:8443/r/${roomId}`],
		[`https://my.omp.sh/#${roomId}#${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		// macOS Foundation re-encodes the legacy separator.
		[`https://my.omp.sh/#${roomId}%23${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
		[
			`http://web.example/collab/#relay.example.com:8443/r/${roomId}.${keyText}`,
			`wss://relay.example.com:8443/r/${roomId}`,
		],
		[
			`https://web.example/collab/#wss://relay.example.com/r/${roomId}.${keyText}`,
			`wss://relay.example.com/r/${roomId}`,
		],
		// Browser wrapper fragments win over relay-like web paths.
		[
			`https://web.example/r/abcdefghij#relay.example.com/r/${roomId}.${keyText}`,
			`wss://relay.example.com/r/${roomId}`,
		],
		[`my.omp.sh/#${roomId}.${keyText}`, `${DEFAULT_RELAY_URL}/r/${roomId}`],
	])("parses %s", (link, wsUrl) => {
		const result = parsed(link);
		expect(result.wsUrl).toBe(wsUrl);
		expect(result.roomId).toBe(roomId);
		expect(Buffer.from(result.key)).toEqual(Buffer.from(key));
	});

	it("rejects insecure remote relays, malformed secrets, and wrapper fragments without a room", () => {
		const insecure = parseCollabLink(`ws://relay.example.com/r/${roomId}#${keyText}`);
		expect("error" in insecure && insecure.error.includes("wss://")).toBe(true);
		for (const secret of ["dG9vc2hvcnQ", "not+base64url/", Buffer.alloc(40, 1).toString("base64url")]) {
			expect("error" in parseCollabLink(`${roomId}.${secret}`)).toBe(true);
		}
		expect(parseCollabLink("https://web.example/#not-a-collab-link")).toEqual({
			error: "Collab link must contain a /r/<roomId> path",
		});
	});

	it("renders web deep links that keep the secret in the fragment and parse back to the same room", () => {
		for (const relay of [DEFAULT_RELAY_URL, "wss://relay.example.com:8443", "ws://localhost:7475"]) {
			const webLink = formatCollabWebLink(relay, roomId, key);
			expect(webLink.startsWith(relay === "ws://localhost:7475" ? "http://" : "https://")).toBe(true);
			const viaWeb = parsed(webLink);
			expect(viaWeb.wsUrl).toBe(parsed(formatCollabLink(relay, roomId, key)).wsUrl);
			expect(viaWeb.roomId).toBe(roomId);
		}
		const url = new URL(formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key));
		expect([url.origin, url.pathname, url.search, url.hash]).toEqual([
			"https://my.omp.sh",
			"/",
			"",
			`#${roomId}.${keyText}`,
		]);
	});

	it("carries the write token in full and web links and omits it from view links", () => {
		const token = generateWriteToken();
		for (const link of [
			formatCollabLink(DEFAULT_RELAY_URL, roomId, key, token),
			formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key, token),
		]) {
			const full = parsed(link);
			expect(Buffer.from(full.key)).toEqual(Buffer.from(key));
			expect(Buffer.from(full.writeToken ?? new Uint8Array())).toEqual(Buffer.from(token));
		}
		expect(parsed(formatCollabLink(DEFAULT_RELAY_URL, roomId, key)).writeToken).toBeUndefined();
	});

	it.each([
		["https://web.example", "https://web.example/#relay.example.com:8443/r/", "wss://relay.example.com:8443"],
		[" https://web.example/ ", "https://web.example/#", DEFAULT_RELAY_URL],
		["https://web.example:8443/collab///", "https://web.example:8443/collab/#", DEFAULT_RELAY_URL],
		["http://localhost:5173/app/", "http://localhost:5173/app/#", DEFAULT_RELAY_URL],
		["https://web.example", "https://web.example/#ws://127.0.0.1:7475/r/", "ws://127.0.0.1:7475"],
	])("normalizes the explicit web UI origin %p", (webUrl, prefix, relay) => {
		const webLink = formatCollabWebLink(relay, roomId, key, undefined, webUrl);
		expect(webLink.startsWith(prefix)).toBe(true);
		expect(parsed(webLink).wsUrl).toBe(`${relay}/r/${roomId}`);
	});

	it.each([undefined, "https://web.example", "http://localhost:5173"])(
		"requires a secure LAN relay for browser links with webUrl %p",
		webUrl => {
			expect(() => formatCollabWebLink("ws://10.0.0.5:7466", roomId, key, undefined, webUrl)).toThrow("wss://");
		},
	);

	it.each([
		["ftp://web.example", "collab.webUrl must start with http:// or https://"],
		["http://web.example", "collab.webUrl must use https:// unless it targets localhost"],
		["https://web.example/?x=1", "collab.webUrl must not include a query string or fragment"],
	])("rejects the web UI origin %p", (webUrl, message) => {
		expect(() => formatCollabWebLink(DEFAULT_RELAY_URL, roomId, key, undefined, webUrl)).toThrow(message);
	});
});

describe("collab wire envelope", () => {
	it("round-trips and rewrites the peer id without touching the payload, and rejects short frames", () => {
		const payload = new Uint8Array([1, 2, 3, 250]);
		const packed = packEnvelope(0xdeadbeef, payload);
		expect(unpackEnvelope(packed)).toEqual({ peerId: 0xdeadbeef, payload });
		rewriteEnvelopePeer(packed, 42);
		expect(unpackEnvelope(packed)).toEqual({ peerId: 42, payload });
		expect(unpackEnvelope(new Uint8Array([0, 0]))).toBeNull();
	});
});

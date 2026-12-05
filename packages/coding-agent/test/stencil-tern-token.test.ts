import { afterEach, describe, expect, it } from "bun:test";
import { ternStencilToken } from "@oh-my-pi/pi-coding-agent/stencil/tern";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "./tools/tern-fake-daemon";

let daemon: FakeDaemon | undefined;

afterEach(async () => {
	await daemon?.close();
	daemon = undefined;
});

/** A daemon whose welcome lists `ops` and that answers stencil requests with `stencil`. */
async function tern(stencil: (id: number) => FakeAnswer, ops = ["browser", "fork", "stencil"]): Promise<FakeDaemon> {
	daemon = await startFakeDaemon(() => null, { welcome: { ops }, stencil });
	return daemon;
}

function pane(fake: FakeDaemon): Record<string, string> {
	return { TERN_PANE_SOCKET: fake.socketPath, TERN_PANE: "5" };
}

/** Unix seconds `seconds` from now. */
function fromNow(seconds: number): number {
	return Math.floor(Date.now() / 1000) + seconds;
}

describe("ternStencilToken", () => {
	it("gets Tern's token once and reuses it", async () => {
		const fake = await tern(() => ({ ok: { token: "t1", expires: fromNow(3600) } }));
		const together = await Promise.all([ternStencilToken(pane(fake)), ternStencilToken(pane(fake))]);
		expect([...together, await ternStencilToken(pane(fake))]).toEqual(["t1", "t1", "t1"]);
		expect(fake.stencils).toHaveLength(1);
	});

	it("asks again for a token about to expire", async () => {
		let asked = 0;
		const fake = await tern(() => ({ ok: { token: `t${++asked}`, expires: fromNow(60) } }));
		expect(await ternStencilToken(pane(fake))).toBe("t1");
		expect(await ternStencilToken(pane(fake))).toBe("t2");
	});

	it("has none while Tern is signed out", async () => {
		const fake = await tern(() => ({ error: { kind: "signed_out", message: "Tern is signed out of Stencil" } }));
		expect(await ternStencilToken(pane(fake))).toBeNull();
	});

	it("never asks a Tern that does not offer it", async () => {
		const fake = await tern(() => ({ ok: { token: "t1", expires: fromNow(3600) } }), ["browser", "fork"]);
		expect(await ternStencilToken(pane(fake))).toBeNull();
		expect(fake.stencils).toHaveLength(0);
	});

	it("has none outside Tern", async () => {
		expect(await ternStencilToken({})).toBeNull();
	});
});

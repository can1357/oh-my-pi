import { describe, expect, it } from "bun:test";
import { type LspServerParams, muxServerKey } from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";

const base: LspServerParams = {
	command: "typescript-language-server",
	args: ["--stdio"],
	cwd: "/workspace/project",
};

describe("muxServerKey", () => {
	it.each<[string, Partial<LspServerParams>, Partial<LspServerParams>]>([
		["equal-by-value args", {}, { args: [...base.args] }],
		["env key order", { env: { A: "1", B: "2" } }, { env: { B: "2", A: "1" } }],
		["an absent env and an empty one", {}, { env: {} }],
		[
			"initialization option key order at every depth",
			{ initializationOptions: { a: 1, nested: { x: 1, y: 2 } } },
			{ initializationOptions: { nested: { y: 2, x: 1 }, a: 1 } },
		],
		["absent initialization options and the empty options the client sends", {}, { initializationOptions: {} }],
	])("ignores %s", (_label, a, b) => {
		expect(muxServerKey({ ...base, ...a })).toBe(muxServerKey({ ...base, ...b }));
	});

	// The registry reuses an idle server purely by key: a server started differently is a different process.
	it.each<[string, Partial<LspServerParams>, Partial<LspServerParams>]>([
		["command", {}, { command: "rust-analyzer" }],
		["cwd", {}, { cwd: "/workspace/other" }],
		["args only", {}, { args: ["--stdio", "--log-level", "4"] }],
		["split and joined arguments", { args: ["--log-level", "4"] }, { args: ["--log-level 4"] }],
		["env only", {}, { env: { NODE_OPTIONS: "--max-old-space-size=8192" } }],
		["provider fingerprint", { fingerprint: "old" }, { fingerprint: "new" }],
		["provider fingerprint presence", {}, { fingerprint: "new" }],
	])("separates servers by %s", (_label, a, b) => {
		expect(muxServerKey({ ...base, ...a })).not.toBe(muxServerKey({ ...base, ...b }));
	});

	it("keeps the legacy identity when no fingerprint is supplied", () => {
		const legacyIdentity = JSON.stringify([base.command, base.args, base.cwd, {}, {}]);
		expect(muxServerKey(base)).toBe(`sha256:${Bun.SHA256.hash(legacyIdentity, "hex")}`);
	});

	it("does not expose environment values in the externally visible key", () => {
		const secret = "secret-language-server-token";
		expect(muxServerKey({ ...base, env: { LANGUAGE_SERVER_TOKEN: secret } })).not.toContain(secret);
	});
});

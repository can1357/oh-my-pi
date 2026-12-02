import { describe, expect, it } from "bun:test";
import {
	classifyMultiplexer,
	hasMultiplexerSession,
	insideMultiplexer,
	isSsh,
	MULTIPLEXER_ENV_KEYS,
	type MultiplexerId,
} from "../../src/driver/mux/detect";

const ORCA = { ORCA_PANE_KEY: "tab-1:1234", ORCA_WORKTREE_ID: "worktree-1" };

describe("hasMultiplexerSession", () => {
	it.each<[MultiplexerId, Record<string, string>, boolean]>([
		["herdr", { HERDR_ENV: "1" }, true],
		["herdr", { HERDR_ENV: "0" }, false],
		["herdr", { HERDR_PANE_ID: "abc" }, true],
		["herdr", { HERDR_TAB_ID: "t1" }, true],
		["herdr", { HERDR_WORKSPACE_ID: "w1" }, true],
		["herdr", { HERDR_PANE_ID: "" }, false],
		["herdr", { HERDR_SOCKET_PATH: "/tmp/x" }, false],
		["tmux", { TMUX: "/tmp/tmux,1,0" }, true],
		["tmux", { TERM: "tmux-256color" }, false],
		["screen", { STY: "1234.pts-0.host" }, true],
		["zellij", { ZELLIJ: "0" }, true],
		["cmux", { CMUX_WORKSPACE_ID: "workspace" }, true],
		["cmux", { CMUX_SURFACE_ID: "surface" }, true],
		["cmux", { CMUX_REMOTE_TRANSPORT: "ssh" }, true],
		["cmux", { CMUX_SOCKET_PATH: "/tmp/cmux.sock" }, false],
		["wmux", { WMUX: "1" }, true],
		["wmux", { WMUX_SURFACE_ID: "3f2a" }, true],
		["wmux", { WMUX: "0" }, false],
		["wmux", { WMUX_SURFACE_ID: "" }, false],
		["wmux", { WMUX_CLI: "C:/wmux/wmux.exe" }, false],
		["orca", ORCA, true],
		["orca", { ORCA_PANE_KEY: ORCA.ORCA_PANE_KEY }, false],
		["orca", { ...ORCA, ORCA_WORKTREE_ID: " " }, false],
		["orca", { TERM_PROGRAM: "orca" }, false],
	])("%s %j → %s", (id, env, expected) => {
		expect(hasMultiplexerSession(id, env)).toBe(expected);
	});
});

describe("classifyMultiplexer / insideMultiplexer", () => {
	// Nested sessions resolve in precedence order, then TERM, then Orca, which keeps the direct render path.
	it.each<[Record<string, string>, MultiplexerId | null, boolean]>([
		[{ HERDR_PANE_ID: "p1", TMUX: "s" }, "herdr", true],
		[{ TMUX: "s", STY: "x" }, "tmux", true],
		[{ STY: "x", ZELLIJ: "0" }, "screen", true],
		[{ ZELLIJ: "0" }, "zellij", true],
		[{ CMUX_WORKSPACE_ID: "w" }, "cmux", true],
		[{ WMUX: "1" }, "wmux", true],
		[{ TERM: "screen-256color" }, "screen", true],
		[{ TERM: "tmux-256color" }, "tmux", true],
		[ORCA, "orca", false],
		[{ ...ORCA, TMUX: "s" }, "tmux", true],
		[{ ...ORCA, ZELLIJ: "0" }, "zellij", true],
		[{ ...ORCA, TERM: "tmux-256color" }, "tmux", true],
		[{ TERM_PROGRAM: "orca" }, null, false],
		[{ ORCA_WORKTREE_ID: ORCA.ORCA_WORKTREE_ID }, null, false],
		[{ WMUX: "0" }, null, false],
		[{}, null, false],
	])("%j → %s (inside: %s)", (env, id, inside) => {
		expect(classifyMultiplexer(env)).toBe(id);
		expect(insideMultiplexer(env)).toBe(inside);
	});

	it("lists every key classification reads, so a sanitized env classifies as a direct terminal", () => {
		const env = { ...ORCA, HERDR_PANE_ID: "p1", TMUX: "s", STY: "x", ZELLIJ: "0", WMUX: "1", TERM: "tmux-256color" };
		const sanitized: Record<string, string> = { ...env };
		for (const key of MULTIPLEXER_ENV_KEYS) delete sanitized[key];
		expect(classifyMultiplexer(sanitized)).toBe(null);
	});
});

it.each([
	[{ SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 51000" }, true],
	[{ SSH_CLIENT: "10.0.0.1 51000 22" }, true],
	[{ SSH_TTY: "/dev/pts/3" }, true],
	[{ SSH_TTY: "" }, false],
	[{}, false],
])("isSsh(%j) → %s", (env, expected) => {
	expect(isSsh(env)).toBe(expected);
});

import { describe, expect, it } from "bun:test";
import { getTerminalId } from "@oh-my-pi/pi-coding-agent/utils/ttyid";
import { usePlatformEnv } from "../helpers/ucodingagen14";

const stdinIsTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

describe("getTerminalId with stdin piped", () => {
	usePlatformEnv([
		"ZELLIJ_PANE_ID",
		"ZELLIJ_SESSION_NAME",
		"TMUX_PANE",
		"CMUX_SURFACE_ID",
		"WEZTERM_PANE",
		"KITTY_WINDOW_ID",
		"TERM_SESSION_ID",
		"WT_SESSION",
	]);

	it.each([
		[{ CMUX_SURFACE_ID: "surface-1234" }, "cmux-surface-1234"],
		[{ TMUX_PANE: "%7", CMUX_SURFACE_ID: "surface-1234" }, "tmux-%7"],
		[{ KITTY_WINDOW_ID: "window-42", CMUX_SURFACE_ID: "surface-1234" }, "cmux-surface-1234"],
		// An empty CMUX_SURFACE_ID falls through to the outer terminal.
		[{ KITTY_WINDOW_ID: "window-42", CMUX_SURFACE_ID: "" }, "kitty-window-42"],
		[{ ZELLIJ_PANE_ID: "123", TMUX_PANE: "%7" }, "zellij-123"],
		[{ ZELLIJ_PANE_ID: "123", ZELLIJ_SESSION_NAME: "work" }, "zellij-work-123"],
		// Path separators in the session name are normalized so the id stays filename-safe.
		[{ ZELLIJ_PANE_ID: "123", ZELLIJ_SESSION_NAME: "foo/bar" }, "zellij-foo-bar-123"],
		[{ KITTY_WINDOW_ID: "window-42", WEZTERM_PANE: "pane-456" }, "kitty-window-42"],
		[{ WEZTERM_PANE: "pane-456", TERM_SESSION_ID: "abc" }, "wezterm-pane-456"],
	])("maps %p to %p", (env, id) => {
		Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
		try {
			Object.assign(process.env, env);
			expect(getTerminalId()).toBe(id);
		} finally {
			if (stdinIsTty) Object.defineProperty(process.stdin, "isTTY", stdinIsTty);
			else delete (process.stdin as { isTTY?: boolean }).isTTY;
		}
	});
});

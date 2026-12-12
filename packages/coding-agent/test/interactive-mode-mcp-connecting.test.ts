import { describe, expect, it, vi } from "bun:test";
import {
	MCP_CONNECTION_STATUS_EVENT_CHANNEL,
	type McpConnectionStatusEvent,
} from "@oh-my-pi/pi-coding-agent/mcp/startup-events";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { logger } from "@oh-my-pi/pi-utils";
import { transcriptText } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

/** InteractiveMode aggregates the SDK's MCP connection lifecycle events into one live status line. */
describe("InteractiveMode MCP connection status", () => {
	const h = useModeHarness({ eventBus: true, terminal: { columns: 120, rows: 10 } });
	const emit = (...events: McpConnectionStatusEvent[]) => {
		for (const event of events) h.eventBus.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event);
	};
	const spyStatus = () => vi.spyOn(h.mode, "showStatus").mockImplementation(() => {});

	it("updates one keyed, non-toast status line as servers connect and fail, before init()", () => {
		const showStatus = spyStatus();
		emit(
			{ type: "connecting", serverNames: ["alpha", "broken", "slow"] },
			{ type: "connected", serverName: "alpha" },
			{ type: "failed", serverName: "broken", error: "missing command", sourcePath: "/tmp/codex/config.toml" },
			{ type: "connected", serverName: "slow" },
		);
		expect(showStatus.mock.calls.map(call => call[0])).toEqual([
			"Connecting to MCP servers: alpha, broken, slow…",
			"Connected: alpha. Still connecting: broken, slow…",
			"Connected: alpha. Failed: broken [config: /tmp/codex/config.toml]: missing command. Still connecting: slow…",
			"MCP finished with failures. Connected: alpha, slow. Failed: broken [config: /tmp/codex/config.toml]: missing command",
		]);
	});

	it("does not render the status when startup.quiet is enabled", () => {
		cfgStartupQuiet.set(h.session.settings, true);
		const showStatus = spyStatus();
		emit({ type: "connecting", serverNames: ["sequential", "critic"] });
		expect(showStatus).not.toHaveBeenCalled();
	});

	it("retries one server without erasing other startup outcomes", () => {
		const showStatus = spyStatus();
		emit(
			{ type: "connecting", serverNames: ["alpha", "retry", "broken"] },
			{ type: "connected", serverName: "alpha" },
			{ type: "failed", serverName: "broken", error: "bad config" },
			{ type: "failed", serverName: "retry", error: "timed out" },
			{ type: "reconnecting", serverName: "retry" },
		);
		expect(showStatus).toHaveBeenLastCalledWith(
			"Connected: alpha. Failed: broken: bad config. Still connecting: retry…",
			expect.anything(),
		);
	});

	it("keeps extension info notices shown during MCP startup and updates one MCP line", () => {
		emit({ type: "connecting", serverNames: ["alpha"] });
		h.mode.showHookNotify("A loaded", "info");
		h.mode.showHookNotify("B loaded", "info");
		emit({ type: "connected", serverName: "alpha" });

		const transcript = transcriptText(h.mode.shell);
		expect(transcript).toContain("A loaded");
		expect(transcript).toContain("B loaded");
		expect(transcript).toContain("Connected to MCP server: alpha.");
		expect(transcript).not.toContain("Connecting to MCP servers");
	});

	it("replaces a failed server's status when its commands return", async () => {
		const { term } = h;
		await term.start();
		emit(
			{ type: "connecting", serverNames: ["alpha"] },
			{ type: "connected", serverName: "alpha" },
			{ type: "failed", serverName: "alpha", error: "missing command" },
		);
		await term.waitFor(screen => screen.join("\n").includes("missing command"));
		emit({ type: "connected", serverName: "alpha" });
		await term.waitFor(screen => screen.join("\n").includes("Connected to MCP server: alpha."));
		expect(term.screen().join("\n")).not.toContain("missing command");
	});

	it("appends the completed MCP status after its connecting line retired into scrollback", async () => {
		const { term, mode } = h;
		await term.start();
		emit({ type: "connecting", serverNames: ["alpha"] });
		for (const name of ["A", "B", "C", "D", "E"]) mode.showHookNotify(`${name} loaded`, "info");
		await term.settle();
		expect(term.scrollback().join("\n")).toContain("Connecting to MCP servers: alpha");
		expect(term.screen().join("\n")).not.toContain("Connecting to MCP servers");

		emit({ type: "connected", serverName: "alpha" });
		await term.waitFor(screen => screen.join("\n").includes("Connected to MCP server: alpha."));
		const visible = term.screen().join("\n");
		expect(visible).not.toContain("Connecting to MCP servers");
		expect(visible).toContain("E loaded");
		// Written once, after the retired line: history is not rewritten.
		expect(term.text().match(/Connecting to MCP servers: alpha/g)).toHaveLength(1);
	});

	it("rejects a malformed payload via the guard instead of letting it throw", () => {
		const showStatus = spyStatus();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const error = vi.spyOn(logger, "error").mockImplementation(() => {});
		h.eventBus.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, { wrong: "shape" });
		expect(showStatus).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});
});

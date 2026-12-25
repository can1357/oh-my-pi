/**
 * The debug tools: the `/debug` menu's entries and its subcommands
 * (`/debug request` runs one directly). Kept apart from the tools themselves
 * so the slash command lists them without loading the tools.
 */

/** Days of disuse after which `/debug clear-cache` removes a session's saved tool outputs. */
export const ARTIFACT_CACHE_MAX_AGE_DAYS = 30;

/**
 * Every debug tool: its id (the subcommand), menu label, description and icon (a symbol name both
 * the terminal's presets and Tern's icon set resolve).
 */
export const DEBUG_TOOLS = [
	{
		id: "open-artifacts",
		label: "Open: artifact folder",
		detail: "Open session artifacts in file manager",
		icon: "folder",
		inline: true,
	},
	{
		id: "performance",
		label: "Report: performance issue",
		detail: "Profile CPU, reproduce, then bundle",
		icon: "gauge",
	},
	{ id: "work", label: "Profile: work scheduling", detail: "Open flamegraph of last 30s", icon: "flame" },
	{ id: "dump", label: "Report: dump session", detail: "Create report bundle immediately", icon: "package" },
	{ id: "memory", label: "Report: memory issue", detail: "Memory statistics + bundle", icon: "ram" },
	{ id: "logs", label: "View: recent logs", detail: "Show last 50 log entries", icon: "list", inline: true },
	{
		id: "system",
		label: "View: system info",
		detail: "Show environment details",
		icon: "computer",
		inline: true,
	},
	{
		id: "terminal",
		label: "View: terminal state",
		detail: "Subprotocols, geometry, scrollback strategy",
		icon: "terminal",
		inline: true,
	},
	{
		id: "protocols",
		label: "Test: terminal protocols",
		detail: "Styling, links, text sizing, graphics, notify",
		icon: "stethoscope",
	},
	{
		id: "request",
		inline: true,
		label: "View: live provider requests",
		detail: "Every agent's current request: phase, timing, retries and headers",
		icon: "broadcast",
	},
	{
		id: "raw-sse",
		label: "View: raw SSE stream",
		detail: "Show live provider SSE frames",
		icon: "wave",
		inline: true,
	},
	{
		id: "remote-debugger",
		label: "Start: JS remote debugger",
		detail: "Expose JavaScriptCore inspector socket (experimental)",
		icon: "bug",
	},
	{
		id: "transcript",
		label: "Export: TUI transcript",
		detail: "Write visible TUI conversation to a temp txt",
		icon: "export",
	},
	{
		id: "clear-cache",
		label: "Clear: artifact cache",
		detail: `Remove saved tool outputs from sessions unused for ${ARTIFACT_CACHE_MAX_AGE_DAYS} days`,
		icon: "eraser",
	},
] as const;

/** A debug tool's id. */
export type DebugTool = (typeof DEBUG_TOOLS)[number]["id"];

/** Whether `id` names a debug tool. */
export function isDebugTool(id: string): id is DebugTool {
	return DEBUG_TOOLS.some(tool => tool.id === id);
}

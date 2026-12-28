import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { mcpConnectingBlock, mcpNoteBlock, mcpOAuthBlock } from "../../../src/modes/controllers/mcp-blocks";
import { McpAuthorizationLink } from "../../../src/ui/transcript/messages/mcp-auth";
import { nativeShell } from "../../helpers/native-shell";

/** The block's rows at `width`, raw (with escapes) and plain, on a terminal that draws hyperlinks. */
function renderLink(url: string, width: number, launchUrl?: string) {
	const term = createTestTerminal(() => ({ main: McpAuthorizationLink({ url, launchUrl }) }), {
		columns: width,
		rows: 200,
		capabilities: { hyperlinks: true },
	});
	const lines = [...term.rows()].map(row => row.trimEnd());
	while (lines.at(-1) === "") lines.pop();
	const plain = lines.map(line => Bun.stripANSI(line));
	// Every row fits a usable viewport, so nothing is cut; below that the wrap width floors.
	if (width >= 16) for (const line of plain) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return { lines, plain };
}

const linkUri = (text: string) => text.match(/\x1b\]8;[^;]*;([^\x1b\x07]+)(?:\x1b\\|\x07)/)?.[1];

const COPY_URL_LABEL = "Copy URL:";
const SHORTCUT_LABEL = "Local shortcut (this machine only):";
const LAUNCH_URL = "http://localhost:14570/launch";
const LONG_AUTH_URL =
	"https://mcp.notion.com/oauth/authorize?response_type=code&client_id=notion-mcp-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A17895%2Fcallback&scope=read%3Aworkspace%20read%3Acontent&state=abcdef0123456789abcdef0123456789";
// #4418 repro: the trailing `code_challenge_method=S256` must survive a row wider than the viewport.
const LINEAR_AUTH_URL = `https://mcp.linear.app/authorize?response_type=code&client_id=abcdefghij0123456789ABCDEFGHIJ0123456789&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fcallback&scope=read%20write%20mcp%3Aall&state=0123456789abcdef0123456789abcdef&code_challenge=5MlkJfN2GhX9uP0rQ7sT8vB1oCwDeFgHiJkLmNoPqRsTuVwXyZ&code_challenge_method=S256`;

/**
 * The URL under `label` as a multi-row terminal selection pastes it: inline after the label,
 * or the unindented rows after it concatenated raw (so a corrupting prefix would show).
 */
function reassembleUrl(plain: string[], label: string): string {
	const start = plain.findIndex(line => line.startsWith(` ${label}`));
	if (start < 0) return "";
	if (plain[start] !== ` ${label}`) return plain[start]!.slice(label.length + 2);
	let joined = "";
	for (const line of plain.slice(start + 1)) {
		if (line.startsWith(" ") || line.trim().length === 0) break;
		joined += line;
	}
	return joined;
}

it("shows the entire OAuth prompt in Tern without fallback rows", async () => {
	await using ui = await nativeShell();
	ui.shell.transcript.append(() => mcpOAuthBlock({ url: LONG_AUTH_URL, interruptKey: "Ctrl+C" }));
	const prompt = ui.tree(ui.surface().main.at(-1)!.id);
	const children = prompt.c ?? [];
	expect(children.filter(node => node.k === "rows").map(node => node.p?.lines)).toEqual([]);
	expect(children).toContainEqual(
		expect.objectContaining({
			k: "text",
			p: expect.objectContaining({ spans: [{ t: "Alternative if browser did not open:", s: "muted" }] }),
		}),
	);
	expect(children.find(node => node.p?.role === "omp.mcp.auth-link")?.c).toContainEqual(
		expect.objectContaining({
			k: "text",
			p: expect.objectContaining({ href: LONG_AUTH_URL, actions: expect.objectContaining({ click: "open" }) }),
		}),
	);
});

it("keeps the plain-terminal instructions aligned with the link when they wrap", () => {
	const term = createTestTerminal(() => ({ main: mcpOAuthBlock({ url: LONG_AUTH_URL, interruptKey: "Ctrl+C" }) }), {
		columns: 40,
		rows: 35,
		capabilities: { hyperlinks: true },
	});
	const rows = term.rows().map(row => Bun.stripANSI(row).trimEnd());
	expect(rows).toContain(" Alternative if browser did not open:");
	expect(rows).toContain(" Click here to authorize");
	const start = rows.findIndex(row => row.includes("Waiting for authorization"));
	expect(rows[start]).toMatch(/^ Waiting for authorization/);
	expect(rows[start + 1]).toMatch(/^ .+to cancel/);
	expect(linkUri(term.rows().find(row => row.includes("Click here to authorize"))!)).toBe(LONG_AUTH_URL);
});

it("keeps the OAuth progress note and changing connection status native", async () => {
	await using ui = await nativeShell();
	const status = signal<TspSpan | undefined>(undefined);
	ui.shell.transcript.append(() => mcpNoteBlock("success", "✓ Authorization completed in browser."));
	ui.shell.transcript.append(() => mcpConnectingBlock("demo", status));
	const [note, connection] = ui.surface().main.slice(-2);
	const spans = (parent: NonNullable<typeof note>) => ui.children(parent).find(node => node.k === "text")?.p.spans;
	expect(spans(note!)).toEqual([{ t: expect.stringContaining("Authorization completed"), s: "success" }]);
	expect(spans(connection!)).toEqual([{ t: expect.stringContaining('Connecting to "demo"'), s: "muted" }]);

	const failed = { t: 'Could not connect to "demo" yet', s: "warning" };
	status.set(failed);
	expect(spans(connection!)).toEqual([failed]);
});

describe("McpAuthorizationLink", () => {
	it("renders a clickable hyperlink label and inline Copy URL row when the row fits the viewport", () => {
		const { lines, plain } = renderLink(LONG_AUTH_URL, 1000);
		expect(lines).toHaveLength(3);
		expect(linkUri(lines[1]!)).toBe(LONG_AUTH_URL);
		expect(plain[1]).toContain("Click here to authorize");
		expect(plain[2]).toBe(` ${COPY_URL_LABEL} ${LONG_AUTH_URL}`);
	});

	it.each([80, 4])(
		"hard-wraps the full URL into unindented chunks at width %p so no trailing parameter drops",
		width => {
			const { plain } = renderLink(LINEAR_AUTH_URL, width);
			const labelRow = plain.indexOf(` ${COPY_URL_LABEL}`);
			expect(plain[labelRow + 1]!.startsWith(" ")).toBe(false);
			expect(reassembleUrl(plain, COPY_URL_LABEL)).toBe(LINEAR_AUTH_URL);
		},
	);

	it("links every wrapped chunk to the full URL under one OSC 8 id so a click never opens a fragment (#20192)", () => {
		const { lines, plain } = renderLink(LINEAR_AUTH_URL, 80);
		const chunks = lines.slice(plain.indexOf(` ${COPY_URL_LABEL}`) + 1);
		expect(chunks.length).toBeGreaterThan(1);
		for (const chunk of chunks) expect(linkUri(chunk)).toBe(LINEAR_AUTH_URL);
		const ids = new Set(chunks.map(chunk => chunk.match(/\x1b\]8;id=([^;]+);/)?.[1]));
		expect([...ids]).toEqual([expect.any(String)]);
	});

	it("keeps the full URL primary and adds a wrapped local shortcut when launchUrl is available", () => {
		const { lines, plain } = renderLink(LINEAR_AUTH_URL, 80, LAUNCH_URL);
		expect(reassembleUrl(plain, COPY_URL_LABEL)).toBe(LINEAR_AUTH_URL);
		expect(linkUri(lines[1]!)).toBe(LINEAR_AUTH_URL);
		expect(reassembleUrl(plain, SHORTCUT_LABEL)).toBe(LAUNCH_URL);
	});

	it.each([undefined, LONG_AUTH_URL])("omits the local-shortcut row for launchUrl %p", launchUrl => {
		const { plain } = renderLink(LONG_AUTH_URL, 1000, launchUrl);
		expect(plain.some(line => line.includes(SHORTCUT_LABEL))).toBe(false);
	});
});

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { CollabController } from "@oh-my-pi/pi-coding-agent/collab/controller";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import "../../src/ui/styles/figures";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { tuiSlash } from "../helpers/codingagen-29";

type Host = NonNullable<InteractiveModeContext["collabHost"]>;

const restoreTheme = currentTheme();
/** QR modules: black on white. */
const QR_MODULES = /\x1b\[47m/;

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
});

afterAll(() => {
	resetSettingsForTest();
	setCurrentTheme(restoreTheme);
});

const fakeHost = (options: { webLink?: string; webViewLink?: string; access?: "view" | "control" } = {}) =>
	({
		link: "relay.example.com/r/full-control",
		viewLink: "relay.example.com/r/read-only",
		webLink: options.webLink ?? "https://my.omp.sh/#full-control",
		webViewLink: options.webViewLink ?? "https://my.omp.sh/#read-only",
		participants: [{ name: "host", role: "host" }],
		access: options.access ?? "control",
	}) as unknown as Host;

/** Makes every CollabHost started from now on publish `host`'s links. */
function mockStartedHostLinks(
	host = fakeHost({ webLink: "https://my.omp.sh/#started-full", webViewLink: "https://my.omp.sh/#started-view" }),
) {
	vi.spyOn(CollabHost.prototype, "start").mockImplementation(function (this: CollabHost): Promise<void> {
		for (const key of ["link", "viewLink", "webLink", "webViewLink", "participants"] as const) {
			Object.defineProperty(this, key, { value: host[key], configurable: true });
		}
		return Promise.resolve();
	});
}

/** Runs `input`, hosting `collabHost` first when given; returns the first status and the presented block. */
async function collab(input: string, collabHost?: Host) {
	const h = tuiSlash({
		present: vi.fn(),
		settings: Settings.isolated({ "collab.relayUrl": "wss://relay.example.com" }),
		session: { registerSessionChangeCallback: () => () => {} },
		sessionManager: { getSessionId: () => "sess-qrcode", onPersistenceNotice: () => () => {} },
		statusLine: { setCollabStatus: () => {}, invalidate: () => {} },
		collabHost: undefined,
	});
	// `/collab` starts rooms through the controller, which builds a real CollabHost.
	h.ctx.collabController = new CollabController(h.ctx);
	if (collabHost) {
		mockStartedHostLinks(collabHost);
		await h.ctx.collabController.start({ access: collabHost.access });
	}
	const previous = h.ctx.collabController.host;
	mockStartedHostLinks();
	expect(await h.run(input)).toBe(true);
	/** The terminal rows (with escapes) of the block `/collab` presented, at `columns`. */
	const presented = (columns: number): string[] => {
		const factory = h.present.mock.calls[0]?.[0] as (() => JSXNode) | undefined;
		if (!factory) throw new Error("/collab presented nothing");
		const term = createTestTerminal(() => ({ main: factory() }), {
			columns,
			rows: 80,
			capabilities: { hyperlinks: true },
		});
		try {
			return [...term.rows()];
		} finally {
			term.dispose();
		}
	};
	return { ctx: h.ctx, previous, status: String(h.showStatus.mock.calls[0]?.[0]), presented };
}

describe("/collab slash command QR code rendering", () => {
	it("status preserves a view-only room's published access", async () => {
		const { status } = await collab("/collab status", fakeHost({ access: "view" }));
		expect(status).toContain("my.omp.sh/#read-only");
		expect(status).not.toContain("my.omp.sh/#full-control");
	});

	it("starts hosting and prints a one-shot full-control QR", async () => {
		const { status, presented } = await collab("/collab");
		expect(status).toContain("my.omp.sh/#started-full");
		expect(presented(120).join("\n")).toMatch(QR_MODULES);
	});

	it("starts hosting and prints a one-shot read-only QR", async () => {
		const { status, presented } = await collab("/collab view");
		expect(status).toContain("my.omp.sh/#started-view");
		expect(status).not.toContain("my.omp.sh/#started-full");
		const fallback = presented(10).join("\n");
		expect(fallback).toContain("https://my.omp.sh/#started-view");
		expect(fallback).not.toContain("https://my.omp.sh/#started-full");
	});

	it("prints the active full-control browser QR when hosting, with the URL on the first status row", async () => {
		// The first row survives transcript clipping.
		const webLink = `https://my.omp.sh/#${"long-collab-token".repeat(8)}`;
		const { status, presented } = await collab("/collab", fakeHost({ webLink }));
		expect(status.split("\n")[0]).toContain(webLink);
		expect(presented(120).join("\n")).toMatch(QR_MODULES);
	});

	it("replaces a view-only room with a control room when /collab asks for control", async () => {
		const { ctx, previous, status } = await collab("/collab", fakeHost({ access: "view" }));
		expect(previous?.stopped).toBe(true);
		expect(ctx.collabHost?.access).toBe("control");
		expect(status).toContain("my.omp.sh/#started-full");
	});

	it("re-prints the view link of a view-only room for /collab view without restarting", async () => {
		const { previous, status } = await collab("/collab view", fakeHost({ access: "view" }));
		expect(previous?.stopped).toBe(false);
		expect(status).toContain("my.omp.sh/#read-only");
	});

	it("prints a one-shot read-only browser QR when hosting", async () => {
		const { status, presented } = await collab("/collab view", fakeHost());
		expect(status).toContain("https://my.omp.sh/#read-only");
		expect(status).not.toContain("https://my.omp.sh/#full-control");
		const clipped = presented(10);
		expect(clipped).toHaveLength(1);
		expect(visibleWidth(clipped[0]!)).toBeLessThanOrEqual(10);
		expect(clipped[0]).toContain("https://my.omp.sh/#read-only");
		expect(clipped[0]).not.toContain("https://my.omp.sh/#full-control");
	});
});

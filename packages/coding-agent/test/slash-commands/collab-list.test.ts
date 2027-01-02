import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { CollabController } from "@oh-my-pi/pi-coding-agent/collab/controller";
import type { CollabHostSnapshot } from "@oh-my-pi/pi-coding-agent/collab/registry";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initTheme } from "../../src/ui/theme/service";
import { tuiSlash } from "../helpers/codingagen-29";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	initTheme();
});

afterEach(() => {
	vi.restoreAllMocks();
});

const snapshot = (over: Partial<CollabHostSnapshot> = {}): CollabHostSnapshot => ({
	instanceId: "0123456789abcdef",
	generation: 2,
	pid: 42,
	sessionId: "sess-tui",
	sessionName: "TUI Session",
	cwd: "/tmp/work/tui",
	model: { provider: "test", id: "model-1" },
	startedAt: 1_700_000_000_000,
	participants: 2,
	relayConnected: true,
	inputRequired: false,
	busy: false,
	access: "control",
	...over,
});

async function collab(hosts: CollabHostSnapshot[] | Error, input = "/collab list") {
	const listSpy = vi.spyOn(registry, "listCollabHosts");
	if (hosts instanceof Error) listSpy.mockRejectedValue(hosts);
	else listSpy.mockResolvedValue(hosts);
	const h = tuiSlash({ settings: { get: () => "" } });
	h.ctx.collabController = new CollabController(h.ctx);
	expect(await h.run(input)).toBe(true);
	const last = (mock: typeof h.showStatus) => Bun.stripANSI(String(mock.mock.calls.at(-1)?.[0] ?? ""));
	return { ...h, listSpy, status: last(h.showStatus), error: last(h.showError) };
}

describe("/collab list slash command", () => {
	it("reports a bounded safe error and accepts another command after listing fails", async () => {
		const h = await collab(new Error(`denied\n\x1b[2J${"x".repeat(1000)}`));
		expect(h.error).toContain("denied");
		expect(h.error).not.toMatch(/[\r\n\x1b]/);
		expect(h.error.length).toBeLessThanOrEqual(200);
		await h.run("/collab status");
		expect(h.showStatus).toHaveBeenCalled();
	});

	it("renders host identity and state without any link", async () => {
		const { status, listSpy } = await collab([snapshot({ inputRequired: true })]);
		expect(listSpy).toHaveBeenCalledTimes(1);
		for (const part of ["TUI Session (sess-tui)", "gen 2", "test/model-1", "pid 42", "1 guest", "input required"]) {
			expect(status).toContain(part);
		}
		expect(status).toMatch(/started \S+/);
		// The way to a link is the explicit CLI command, never an inline URL.
		expect(status).toContain("collab link 0123456789abcdef");
		expect(status).not.toMatch(/https?:\/\//);
	});

	it("renders each host's activity state and shows none for a host that does not report it", async () => {
		const { status } = await collab([
			snapshot({ instanceId: "aaaaaaaaaaaaaaaa", busy: true }),
			snapshot({ instanceId: "bbbbbbbbbbbbbbbb", busy: false }),
			snapshot({ instanceId: "cccccccccccccccc", busy: null }),
		]);
		const details = status.split("\n").filter(line => line.includes("pid 42"));
		expect(details).toHaveLength(3);
		expect(details[0]).toContain("relay connected, working,");
		expect(details[1]).toContain("relay connected, idle,");
		// An older host reports nothing, and the row guesses nothing.
		expect(details[2]).not.toMatch(/working|idle/);
	});

	it("renders how many background jobs a host waits on only while it waits on some", async () => {
		const { status } = await collab([
			snapshot({ instanceId: "aaaaaaaaaaaaaaaa", busy: false, backgroundJobs: 3 }),
			snapshot({ instanceId: "bbbbbbbbbbbbbbbb", backgroundJobs: 0 }),
			snapshot({ instanceId: "cccccccccccccccc" }),
		]);
		const details = status.split("\n").filter(line => line.includes("pid 42"));
		expect(details).toHaveLength(3);
		expect(details[0]).toContain("relay connected, idle, waiting on 3 background jobs,");
		expect(details[1]).not.toContain("background job");
		expect(details[2]).not.toContain("background job");
	});

	it("points view-only hosts at the --view link command", async () => {
		const { status } = await collab([snapshot({ access: "view", relayConnected: false })]);
		expect(status).toContain("collab link 0123456789abcdef --view");
		expect(status).toContain("relay reconnecting");
	});

	it("shows an empty-state message when no hosts are active", async () => {
		expect((await collab([])).status).toContain("No active Collab hosts");
	});

	it("rejects list arguments instead of guessing at a link mode", async () => {
		const h = await collab([snapshot()], "/collab list view");
		expect(h.listSpy).not.toHaveBeenCalled();
		expect(h.error).toContain("Usage: /collab list");
		expect(h.error).toContain("collab link");
		expect(h.showStatus).not.toHaveBeenCalled();
	});
});

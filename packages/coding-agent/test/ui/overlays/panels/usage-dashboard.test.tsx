/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { CORPUS_NOW, corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import type { TspTableColumn } from "@oh-my-pi/pi-wire";
import { UsageDashboard } from "../../../../src/ui/overlays/panels/usage-dashboard";
import { UsageDashboardModel } from "../../../../src/ui/overlays/panels/usage-dashboard-model";

const NOW = CORPUS_NOW;

const limit = (
	provider: string,
	windowId: string,
	label: string,
	usedFraction: number,
	status: UsageLimit["status"],
): UsageLimit => ({
	id: `${provider}:${windowId}:${label}`,
	label,
	scope: { provider, windowId },
	window: { id: windowId, label: windowId },
	amount: { usedFraction, unit: "percent" },
	status,
});

const report = (
	provider: string,
	email: string,
	limits: UsageLimit[],
	extra: Partial<UsageReport> = {},
): UsageReport => ({ provider, fetchedAt: NOW - 90_000, limits, metadata: { email }, ...extra });

// Anthropic names a personal account's organization `<email>'s Organization`.
it("names an account's organization in Details only when it adds to the email", () => {
	const claude = (email: string, orgName: string) =>
		report("anthropic", email, [limit("anthropic", "7d", "Claude 7 Day", 0.4, "ok")], {
			metadata: { email, orgName },
		});
	const model = new UsageDashboardModel({
		reports: [
			claude("me@test", "me@test's Organization"),
			claude("me@test", "Team Org"),
			claude("acme", "acme-labs"),
		],
		renderDetail: () => "",
		loadActivity: async () => {},
		onClose: () => {},
		terminalRows: () => 40,
		now: () => NOW,
	});
	model.setView("detail");
	createRoot(dispose => {
		try {
			const nodes = resolveChildren(() => <UsageDashboard model={model} />);
			const tern = JSON.stringify(describeTree(nodes()[0]!, corpusEnvironment("dark"), 120));
			expect(tern).toContain('"me@test"');
			expect(tern).toContain('"me@test (Team Org)"');
			expect(tern).toContain('"acme (acme-labs)"');
			expect(tern).not.toContain("me@test's Organization");
		} finally {
			dispose();
		}
	});
});

/** Every node under `node`, itself included. */
function walk(node: UiNode): UiNode[] {
	return [node, ...node.children().flatMap(walk)];
}

it("lets Tern keep the 30-day figure whole and shorten long account names instead of hiding them", async () => {
	const model = new UsageDashboardModel({
		reports: [report("anthropic", "me@test", [limit("anthropic", "7d", "Claude 7 Day", 0.4, "ok")])],
		renderDetail: () => "",
		loadActivity: async push =>
			push([{ day: new Date(NOW).toISOString().slice(0, 10), cost: 1234.56, requests: 4321 }]),
		onClose: () => {},
		terminalRows: () => 40,
		now: () => NOW,
	});
	await model.loaded;
	createRoot(dispose => {
		try {
			const nodes = resolveChildren(() => <UsageDashboard model={model} />);
			const month = walk(nodes()[0]!).find(node => node.key() === "month")!;
			expect(month.props().title).toContain("4,321 requests");
			const figure = walk(month).find(node => node.key() === "figure")!;
			expect(figure.props()).toMatchObject({ wrap: true });
			expect(figure.children()[0]!.props()).toMatchObject({ shrink: 0, wrap: "none" });

			model.setView("detail");
			const table = walk(nodes()[0]!).find(node => node.kind === "table")!;
			const { cols } = table.props() as { cols: TspTableColumn[] };
			expect(cols.find(column => column.id === "account")).toMatchObject({ truncate: "middle", grow: 1 });
		} finally {
			dispose();
		}
	});
});

// Two workspaces of one email, one paying with credits and one its spend cap stops, beside an account
// whose spend cap is no stop while included usage still covers it.
it("names each credit-funded workspace on the card and in Details", () => {
	const codex = (email: string, accountId: string, used: number, credits: UsageReport["credits"]) =>
		report("openai-codex", email, [limit("openai-codex", "7d", "7 days", used, used >= 1 ? "exhausted" : "ok")], {
			metadata: { email, accountId },
			credits,
		});
	const model = new UsageDashboardModel({
		reports: [
			codex("shared@test", "ws-personal", 1, {
				balance: "20",
				unit: "credits",
				hasCredits: true,
				includedUsageAllowed: false,
				funding: "credits",
			}),
			codex("shared@test", "ws-team", 1, {
				balance: "40",
				unit: "credits",
				hasCredits: true,
				spendCapReached: true,
				includedUsageAllowed: false,
				funding: "blocked",
			}),
			codex("covered@test", "ws-covered", 0.4, {
				balance: "50",
				unit: "credits",
				hasCredits: true,
				spendCapReached: true,
				includedUsageAllowed: true,
				funding: "included",
			}),
		],
		renderDetail: () => "",
		loadActivity: async () => {},
		onClose: () => {},
		terminalRows: () => 40,
		now: () => NOW,
	});
	const env = corpusEnvironment("dark");
	let nodes!: () => readonly UiNode[];
	let dispose!: () => void;
	createRoot(done => {
		dispose = done;
		nodes = resolveChildren(() => <UsageDashboard model={model} />);
	});
	try {
		const terminal = paintNode(env, nodes()[0]!, 60).rows.map(stripEscapes).join("\n");
		expect(terminal).toContain("20 credits · paying · shared@test (ws-personal)");
		expect(terminal).toContain("40 credits · capped · shared@test (ws-team)");
		expect(terminal).not.toContain("covered@test");
		const grid = paintNode(env, nodes()[0]!, 180).rows.map(stripEscapes).join("\n");
		expect(grid).toContain("(ws-personal)");
		expect(grid).toContain("(ws-team)");

		model.setView("detail");
		const tern = JSON.stringify(describeTree(nodes()[0]!, env, 120));
		expect(tern).toContain("Credits · shared@test (ws-personal)");
		expect(tern).toContain("Credits · shared@test (ws-team)");
		expect(tern).toContain("40 credits · spend cap reached");
	} finally {
		dispose();
	}
});

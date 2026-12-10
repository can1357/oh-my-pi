/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * What the inline selectors and hook dialogs send a Tern terminal: each replaces the composer in
 * the dock, as a card there or as a `picker` Tern hoists into `layer`, and the composer comes back
 * when it closes.
 */
import { describe, expect, it, vi } from "bun:test";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { DEBUG_TOOLS } from "../src/debug/menu";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { HistorySearch } from "../src/ui/overlays/pickers/history-search";
import { ResetUsageSelector } from "../src/ui/overlays/pickers/reset-usage-selector";
import { TreeSelector, type TreeSelectorNode } from "../src/ui/overlays/pickers/tree-selector";
import { nativeShell } from "./helpers/native-shell";
import { useModeHarness } from "./helpers/tcodingagen19";

/** The lookup of the native-shell helper these checks read the document through. */
interface NativeDocument {
	node(kind: string, key?: string): { parent: string | null; p: Record<string, unknown> };
}

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESCAPE = "\x1b[27u";

describe("inline selectors in a Tern terminal", () => {
	const h = useModeHarness();
	/** Two signed-in Anthropic OAuth accounts, `org-a` and `org-b`. */
	const signInTwoAccounts = () =>
		h.authStorage.credentials.set(
			"anthropic",
			["org-a", "org-b"].map(orgId => ({
				type: "oauth" as const,
				access: `token-${orgId}`,
				refresh: `refresh-${orgId}`,
				expires: Date.now() + 3_600_000,
				accountId: `account-${orgId}`,
				email: `${orgId}@example.test`,
				orgId,
			})),
		);

	/** Whether the native document holds a node of `kind`. */
	const has = (ui: NativeDocument, kind: string): boolean => {
		try {
			ui.node(kind);
			return true;
		} catch {
			return false;
		}
	};
	/** The picker Tern holds: hoisted into `layer`, with the composer out of the dock. */
	const sheet = (ui: NativeDocument): TspPickerProps => {
		const picker = ui.node("picker");
		expect(picker.parent).toBe("layer");
		expect(has(ui, "editor")).toBe(false);
		return picker.p as TspPickerProps;
	};

	it("/debug is a titled card in the composer's place: keys move and filter its list, Escape restores the composer", async () => {
		await using ui = await nativeShell(h.mode.shell);
		expect(has(ui, "editor")).toBe(true);
		await h.mode.showDebugSelector();

		const card = ui.node("card");
		expect(card.id.startsWith("dock/")).toBe(true);
		expect(card.p).toMatchObject({ role: "omp.overlay", head: "Debug Tools" });
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(false);
		const list = () => ui.node("list", "list");
		expect(list().p).toMatchObject({ empty: "No items", max: { lines: 7 } });
		expect(list().c).toHaveLength(DEBUG_TOOLS.length);
		expect(list().p.selected).toBe(ui.node("item", "open-artifacts").id);
		expect(ui.node("text", "status").p.spans).toEqual([{ s: "muted", t: "Type to search" }]);

		ui.type(DOWN);
		expect(list().p.selected).toBe(ui.node("item", "performance").id);
		ui.type("log");
		expect(list().p.filter).toBe("log");
		expect(ui.node("text", "status").p.spans).toEqual([{ s: "muted", t: "Search: log" }]);
		expect(list().c.length).toBeLessThan(DEBUG_TOOLS.length);
		expect(list().c).toContain(ui.node("item", "logs").id);

		ui.type(ESCAPE);
		expect(has(ui, "card")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
	});

	it("/debug runs the tool a click on its row names and gives the composer back", async () => {
		await using ui = await nativeShell(h.mode.shell);
		await h.mode.showDebugSelector();
		const blocks = h.mode.shell.transcript.blocks().length;
		ui.send({ ev: "select", sf: ui.sf, id: ui.node("list", "list").id, item: "terminal" });
		await Bun.sleep(0);

		expect(has(ui, "card")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
		expect(h.mode.shell.transcript.blocks().length).toBeGreaterThan(blocks);
	});

	it("/login marks a provider without a credential as not signed in, not as failed", async () => {
		await using ui = await nativeShell(h.mode.shell);
		const checked = vi.spyOn(h.session.modelRegistry, "getApiKeyForProvider");
		await h.mode.showOAuthSelector("login");

		const picker = sheet(ui);
		expect(picker).toMatchObject({ title: "Sign in", layout: "cards", size: "md" });
		const unconfigured = picker.items!.filter(item => item.detail === "Not configured");
		expect(unconfigured.length).toBeGreaterThan(0);
		expect(unconfigured.every(item => item.dot === "muted")).toBe(true);
		// Only credentials the picker can act on are validated.
		const validated = new Set(checked.mock.calls.map(call => call[0]));
		expect(unconfigured.some(item => validated.has(item.id))).toBe(false);

		ui.type(ESCAPE);
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
	});

	it("/logout lists the signed-in provider, then its accounts, each as a hoisted picker", async () => {
		await signInTwoAccounts();
		await using ui = await nativeShell(h.mode.shell);
		await h.mode.showOAuthSelector("logout");
		const providers = sheet(ui);
		expect(providers.title).toBe("Sign out");
		expect(providers.items!.map(item => item.id)).toEqual(["anthropic"]);

		await h.mode.showOAuthSelector("logout", "anthropic");
		const accounts = sheet(ui);
		expect(accounts.items).toHaveLength(2);
		ui.type(ESCAPE);
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
	});

	it("/session pin picks an account of the model's provider from a hoisted picker", async () => {
		await signInTwoAccounts();
		await using ui = await nativeShell(h.mode.shell);
		await h.mode.showSessionPinSelector();
		const picker = sheet(ui);
		expect(picker.items).toHaveLength(2);
		expect(picker.selected).toBe(picker.items![0]!.id);

		ui.type(DOWN);
		expect(ui.node("picker").p.selected).toBe(picker.items![1]!.id);
		ui.type(ENTER);
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
		expect(
			h.authStorage.oauth.accounts("anthropic", h.session.sessionId).find(account => account.active)?.orgId,
		).toBe("org-b");
	});

	it("/session unpin releases the pinned account so selection is automatic again", async () => {
		await signInTwoAccounts();
		const status = vi.spyOn(h.mode, "showStatus");
		const runtime = { ctx: h.mode, draftDetached: true };
		const pinned = h.authStorage.oauth.accounts("anthropic", h.session.sessionId).find(a => a.orgId === "org-b");
		expect(h.session.pinCurrentProviderOAuthAccount(pinned!.credentialId)).toBe(true);

		await executeBuiltinSlashCommand("/session unpin", runtime);
		expect(status.mock.lastCall?.[0]).toBe(
			"Unpinned org-b@example.test (org-b); Anthropic (Claude Pro/Max) account selection is automatic again.",
		);
		expect(h.authStorage.oauth.accounts("anthropic", h.session.sessionId).some(a => a.active)).toBe(false);

		await executeBuiltinSlashCommand("/session unpin", runtime);
		expect(status.mock.lastCall?.[0]).toBe("No Anthropic (Claude Pro/Max) account is pinned to this session.");
	});

	it("/effort is a hoisted picker whose row click highlights and whose confirm applies the level", async () => {
		await using ui = await nativeShell(h.mode.shell);
		h.mode.showThinkingSelector();
		const picker = sheet(ui);
		expect(picker).toMatchObject({ title: "Thinking level", size: "md", layout: "rows" });
		const target = picker.items!.find(item => item.id !== picker.selected)!;

		ui.send({ ev: "select", sf: ui.sf, id: ui.node("picker").id, item: target.id });
		expect(ui.node("picker").p.selected).toBe(target.id);
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("picker").id, act: "confirm" });
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
		expect(String(h.session.configuredThinkingLevel())).toBe(target.id);
	});

	it("history search, the session tree and the reset picker are hoisted pickers in the composer's place", async () => {
		await using ui = await nativeShell(h.mode.shell);
		const entries = [
			{ id: 1, prompt: "first prompt", created_at: 1_700_000_000 },
			{ id: 2, prompt: "second prompt", created_at: 1_700_000_100 },
		];
		const history = h.mode.showEditorAreaDialog(() => (
			<HistorySearch
				source={{ search: () => entries, getRecent: () => entries, delete: () => {} }}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		));
		expect(sheet(ui)).toMatchObject({
			title: "History",
			size: "md",
			noun: "prompts",
			placeholder: "Search prompts…",
		});
		expect(sheet(ui).items!.map(item => item.label)).toEqual(["first prompt", "second prompt"]);
		history.close();
		expect(has(ui, "editor")).toBe(true);

		const result: TreeSelectorNode = {
			entry: {
				type: "message",
				id: "result",
				parentId: "call",
				timestamp: "2026-01-01T00:00:00Z",
				message: {
					role: "toolResult",
					toolCallId: "t1",
					toolName: "bash",
					content: [{ type: "text", text: "alpha\nbeta\n" }],
					isError: false,
					timestamp: 0,
				},
			},
			children: [],
		};
		const roots: TreeSelectorNode[] = [
			{
				entry: {
					type: "message",
					id: "user",
					parentId: null,
					timestamp: "2026-01-01T00:00:00Z",
					message: { role: "user", content: "# Title\n\nbody  text", timestamp: 0 },
				},
				children: [result],
			},
		];
		const tree = h.mode.showEditorAreaDialog(() => (
			<TreeSelector
				roots={roots}
				currentLeafId="result"
				terminalHeight={40}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		));
		const treeSheet = sheet(ui);
		expect(treeSheet).toMatchObject({ title: "Session tree", size: "lg", layout: "tree", preview: "side" });
		// Row text folds line breaks to spaces and keeps the other spacing.
		expect(treeSheet.items![0]!.label).toEqual([
			{ t: "user: ", s: "accent strong" },
			{ t: "# Title  body  text", s: "accent strong" },
		]);
		// The selected tool result previews as what `/copy` would take: named by its tool, output as code.
		expect(treeSheet.selected).toBe("result");
		expect(ui.node("text").p).toMatchObject({ role: "omp.picker.title", text: "Bash result" });
		expect(ui.node("code").p).toMatchObject({ text: "alpha\nbeta", wrap: true });
		tree.close();

		const reset = h.mode.showEditorAreaDialog(() => (
			<ResetUsageSelector
				accounts={[
					{
						label: "one@example.test",
						provider: "anthropic",
						providerLabel: "Claude",
						availableCount: 2,
						redeemableCount: 2,
						target: { credentialId: 1, provider: "anthropic" },
						active: true,
					},
				]}
				onSelect={() => {}}
				onCancel={() => {}}
			/>
		));
		expect(sheet(ui)).toMatchObject({ title: "Rate-limit resets", size: "md" });
		reset.close();
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
	});

	it("a hook select is a hoisted picker; an inline one is a dock card whose row click answers", async () => {
		await using ui = await nativeShell(h.mode.shell);
		const plain = h.mode.showHookSelector("Pick a fruit", ["Apple", "Banana"]);
		expect(sheet(ui)).toMatchObject({ title: "Pick a fruit", size: "md", noun: "options" });
		ui.type(DOWN);
		ui.type(ENTER);
		expect(await plain).toBe("Banana");
		expect(has(ui, "editor")).toBe(true);

		const inline = h.mode.showHookSelector("Save where?", ["Project", "Global"], { inline: true });
		const card = ui.node("card");
		expect(card.id.startsWith("dock/")).toBe(true);
		expect(card.p).toMatchObject({ role: "omp.overlay.hook-select", head: "Save where?" });
		expect(has(ui, "picker")).toBe(false);
		expect(has(ui, "editor")).toBe(false);
		ui.send({ ev: "select", sf: ui.sf, id: ui.node("list", "list").id, item: "1" });
		expect(await inline).toBe("Global");
		expect(has(ui, "card")).toBe(false);
		expect(has(ui, "editor")).toBe(true);
	});

	it("/secrets add rejects an inline value and doesn't display a short value supplied as its name", async () => {
		await using ui = await nativeShell(h.mode.shell);
		const warn = vi.spyOn(h.mode, "showWarning");
		const runtime = { ctx: h.mode, draftDetached: true };
		await executeBuiltinSlashCommand("/secrets add name misplaced-value", runtime);
		expect(warn.mock.lastCall?.[0]).toBe(
			"Usage: /secrets [list | add [name] | rm <name> | rm #<n>]. Enter values only in the hidden prompt.",
		);
		expect(has(ui, "input")).toBe(false);

		const adding = executeBuiltinSlashCommand("/secrets add x42", runtime);
		ui.type("x42");
		expect(ui.node("input").p).toMatchObject({ text: "•••" });
		expect(JSON.stringify(ui.tree("dock"))).not.toContain("x42");
		ui.type(ENTER);
		await adding;
		expect(warn.mock.lastCall?.[0]).toBe("The name resembles a secret value. Choose a different name.");
		expect(has(ui, "input")).toBe(false);
	});

	it("masked hook input renders only bullets and maps a pasted astral character to one editable cell", async () => {
		await using ui = await nativeShell(h.mode.shell);
		const input = h.mode.showHookInput("Secret value", undefined, { secret: true });
		const { id } = ui.node("input");
		ui.send({ ev: "edit", sf: ui.sf, id, from: 0, to: 0, len: 0, text: "🔑abc", cursor: 5 });
		expect(ui.node("input").p).toMatchObject({ text: "••••", cursor: 4 });
		ui.send({ ev: "edit", sf: ui.sf, id, from: 1, to: 2, len: 4, text: "X", cursor: 2 });
		expect(ui.node("input").p).toMatchObject({ text: "••••", cursor: 2 });
		ui.type(ENTER);
		expect(await input).toBe("🔑Xbc");
	});

	it("a hook confirm answers from its picker; hook input and editor take the composer's place with the keyboard", async () => {
		await using ui = await nativeShell(h.mode.shell);
		const confirm = h.mode.showHookConfirm("Delete?", "This cannot be undone.");
		expect(sheet(ui)).toMatchObject({ title: "Delete?", subtitle: "This cannot be undone." });
		ui.type(ENTER);
		expect(await confirm).toBe(true);

		const input = h.mode.showHookInput("Name the thing", "e.g. widget");
		const field = ui.node("input");
		expect(field.id.startsWith("dock/")).toBe(true);
		expect(has(ui, "editor")).toBe(false);
		ui.type("gadget");
		expect(ui.node("input").p.text).toBe("gadget");
		ui.type(ENTER);
		expect(await input).toBe("gadget");
		expect(has(ui, "editor")).toBe(true);

		const editor = h.mode.showHookEditor("Describe the thing", "first line");
		const area = ui.node("editor");
		expect(area.id.startsWith("dock/")).toBe(true);
		// The editor may fill the pane less the rows its chrome and the status rows take.
		expect(area.p).toMatchObject({ text: "first line", maxLines: Math.max(3, h.mode.shell.size().rows - 12) });
		ui.type(ESCAPE);
		expect(await editor).toBeUndefined();
		expect(ui.node("editor").p.text).toBe("");
	});
});

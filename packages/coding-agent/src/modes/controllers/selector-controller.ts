import { type AgentMessage, type AgentToolResult, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, UsageReport } from "@oh-my-pi/pi-ai";
import { LoginCancelledError } from "@oh-my-pi/pi-ai/error";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createRoot, effect, type JSXNode, type KeyEvent, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, shiftImageAtoms } from "../../atoms";
import { actionKey, formatKeyHint } from "../../ui/keys/hints";
import {
	errorMessage,
	getAgentDir,
	getProjectDir,
	logger,
	normalizePathForComparison,
	sanitizeText,
} from "@oh-my-pi/pi-utils";
import { ADVISOR_DEFAULT_TOOL_NAMES } from "../../advisor/advise-tool";
import { loadWatchdogConfigFile, resolveAdvisorConfigEditPath, saveWatchdogConfigFile } from "../../advisor/config";
import { reset as resetCapabilities } from "../../capability";
import type { AdvisorConfigScope } from "../../advisor/advisor-config-types";
import { showGitOverlay } from "../../cli/git-tui";
import { formatLoginIdentity, loginFollowUps } from "../../cli/oauth-terminal";
import {
	acquireModelRoleMutation,
	applyModelPreset,
	editSessionModelRole,
	formatModelPresetSwitch,
	roleModelCandidates,
	saveSessionModelPreset,
	unsavedModelPresetWarning,
} from "../../config/model-presets";
import { resolveAdvisorRoleSelection, resolveModelOverride, resolveModelRoleValue } from "../../config/model-resolver";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { formatModelSelectorValue } from "../../config/model-selector";
import type { ModelSpeed } from "../../config/service-tier";
import { configuredProviderIconValue, saveProviderIcon } from "../../config/provider-icons";
import { settings } from "../../config/settings";
import { createSettingsHost } from "../../config/settings-ui";
import { createPluginSettingsHost } from "../../extensibility/plugins/settings-host";
import { clearPluginRootsAndCaches, resolveActiveProjectRegistryPath } from "../../discovery/helpers";
import {
	getInstalledPluginsRegistryPath,
	getMarketplacesCacheDir,
	getMarketplacesRegistryPath,
	getPluginsCacheDir,
	MarketplaceManager,
} from "../../extensibility/plugins/marketplace";
import type {
	AgentHubOpenOptions,
	InteractiveModeContext,
	ResumeSessionOptions,
	SubmittedUserInput,
} from "../../modes/types";
import { parsePanelSettings } from "../../panel/config";
import type { PanelRunOptions, PanelRunPreview, PanelRunResult } from "../../panel/runtime";
import { cfgPanel } from "../../panel/settings";
import { formatPanelCompletionStatus, formatPanelProgress } from "../../panel/status";
import type { PanelPersona, PanelSettings, PanelTaskMode } from "../../panel/types";
import { AgentRegistry } from "../../registry/agent-registry";
import { type AgentViewSession, isLocalAgentSession } from "../../session/agent-session-handle";
import type { SessionOAuthAccountList } from "../../session/agent-session-types";
import type { AiuTotals } from "../../session/aiu-billing";
import type { ResetCreditAccountStatus, ResetCreditRedeemOutcome } from "../../session/auth-storage";
import { credentialStoreLabel } from "../../session/auth-broker-config";
import {
	createForeignSessionStore,
	foreignSessionListings,
	foreignSessionSourceName,
	persistForeignSession,
} from "../../session/foreign-session-import";
import type { ForeignSessionInfo, ForeignSessionSource } from "../../session/foreign-session-store";
import { previewModelCompactionPoint, setModelCompactionPoint } from "../../session/model-compaction-threshold";
import { isTranscriptEntry, type TranscriptEntry } from "../../session/session-context";
import { isUserRequestEntry } from "../../session/transcript/transcript-entry";
import { jobResults } from "../../session/transcript/tool-execution";
import type { TurnAct, TurnMessage } from "../../session/transcript/transcript-actions";
import type { SessionEntry, SessionTreeNode } from "../../session/session-entries";
import {
	findSessionContinuation,
	readFamilyTree,
	readSessionInfo,
	type SessionInfo,
} from "../../session/session-listing";
import { sessionLeafCounts } from "../../session/conversation-tree";
import { SessionManager } from "../../session/session-manager";
import { loadPinnedSessionIds, setSessionPinned } from "../../session/session-pins";
import { FileSessionStorage } from "../../session/session-storage";
import { listLogoutAccounts, logoutCredential } from "../../slash-commands/helpers/logout";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import type { LogoutAccount, LogoutAccountAction } from "../view-model/overlays/logout-account-selector";
import { describeRedeemOutcome, toResetUsageAccounts } from "../../slash-commands/helpers/reset-usage";
import { toSessionPinAccounts } from "../../slash-commands/helpers/session-pin";
import { requestUsageReports } from "../../slash-commands/helpers/usage-report";
import {
	accountIdentityLabel,
	collectStoredAccounts,
	usageAuthRejectedHint,
	collectUnreportedAccounts,
	selectReportableAccounts,
} from "../../slash-commands/helpers/usage-accounts";
import { loadDailyActivity } from "../../stats/activity-client";
import { AUTO_THINKING, concreteThinkingLevel, parseConfiguredThinkingLevel } from "../../thinking/levels";
import { type ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { AgentProgress } from "../../task/task-details";
import type { ToolSession } from "../../tools";
import { AskTool } from "../../tools/ask";
import { cfgTodoBackend, NATIVE_TODO_BACKEND } from "../../tools/settings";
import { liveDeviceSettingOptions } from "../../live/devices";
import { type AskToolDetails } from "../../tools/details/ask";
import { sanitizeDisplayWarnings, shortenPath } from "../../utils/render-utils";
import { ToolAbortError } from "../../tools/tool-errors";
import { captureBrowserSession } from "../../utils/browser-session";
import { copyToClipboard } from "../../utils/clipboard";
import { feedback } from "../view-model/chrome/status-notice";
import { openPath } from "../../utils/open";
import { setSessionTerminalTitle } from "../../utils/title-generator";
import { createAgentsHubDeps } from "../agents-hub-deps";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";
import { collapseSharedUsageReports } from "../../session/usage-display";
import { limitMatchesActiveAccount } from "../../slash-commands/helpers/active-oauth-account";
import { createAgentHubRuntime } from "../agent-hub-runtime";
import { AgentLifecycleManager } from "../../registry/agent-lifecycle";
import { type AgentRef, MAIN_AGENT_ID } from "../../registry/agent-registry";
import { listLiveToolRecords, liveToolRecordFromSession } from "../../extensibility/inventory/live-tool-session";
import { createExtensionDashboardRuntime } from "../components/extensions/dashboard-runtime";
import { type ModelRoleSelectionScope } from "../view-model/overlays/model-hub";
import { createModelBrowserSource } from "../model-browser-source";
import { formatSessionContinuationNotice } from "../persistence-failure";
import { type ResetUsageAccount } from "../view-model/overlays/reset-usage-selector";
import type { BranchVariantPath, RewindOpen } from "../view-model/overlays/rewind-selector";
import type { SubmenuOption } from "../../config/settings-defs";
import { PanelConfirmation, type PanelConfirmationOptions } from "../components/panel-confirmation";
import { PanelLineupBuilder } from "../components/panel-lineup-builder";
import { PanelPersonaEditor } from "../components/panel-persona-editor";
import { PanelRolePicker } from "../components/panel-role-picker";
import { renderUsageReports } from "./command-controller";
import type { SessionObserverRegistry } from "../../task/session-observer-registry";
import type { AdvisorConfigCallbacks, AdvisorConfigDeps } from "../../ui/overlays/advisor-config/model";
import { presentShellInspector } from "../../ui/apps/shell-visualizer";
import { AdvisorConfigOverlay } from "../../ui/overlays/advisor-config/advisor-config";
import { AgentTranscriptViewer } from "../../ui/overlays/panels/agent-transcript-viewer";
import {
	AgentTranscriptViewerModel,
	type ViewerTranscriptActions,
} from "../../ui/overlays/panels/agent-transcript-viewer-model";
import { ExtensionDashboard } from "../../ui/overlays/panels/extensions-dashboard";
import { ExtensionDashboardModel } from "../../ui/overlays/panels/extensions-dashboard-model";
import { LoginDialog, LoginDialogState } from "../../ui/overlays/panels/login-dialog";
import { UsageDashboard } from "../../ui/overlays/panels/usage-dashboard";
import { UsageDashboardModel } from "../../ui/overlays/panels/usage-dashboard-model";
import { AgentHub, type AgentHubHandle, type AgentHubProps } from "../../ui/overlays/pickers/agent-hub";
import { AgentsHub, type AgentsHubHandle } from "../../ui/overlays/pickers/agents-hub";
import { CopySelector } from "../../ui/overlays/pickers/copy-selector";
import { HistorySearch } from "../../ui/overlays/pickers/history-search";
import { LogoutAccountSelector } from "../../ui/overlays/pickers/logout-account-selector";
import { ModelHub, type ModelHubProps } from "../../ui/overlays/pickers/model-hub";
import type { ModelHubState } from "../../ui/overlays/pickers/model-hub-state";
import { ModelPicker, type ModelPickerProps, prewarmModelPicker } from "../../ui/overlays/pickers/model-picker";
import { type OAuthAuthState, OAuthSelector } from "../../ui/overlays/pickers/oauth-selector";
import {
	PICTURE_EXTENSIONS,
	PictureBrowser,
	ProviderIconSheet,
} from "../../ui/overlays/pickers/provider-icon-selector";
import { chooseFile } from "../../utils/file-dialog";
import { ResetUsageSelector } from "../../ui/overlays/pickers/reset-usage-selector";
import { hasRewindPoint, RewindSelector } from "../../ui/overlays/pickers/rewind-selector";
import { SessionAccountSelector } from "../../ui/overlays/pickers/session-account-selector";
import {
	SessionSelector,
	sessionSelectorFocus,
	type SessionSelectorProps,
} from "../../ui/overlays/pickers/session-selector";
import { ThinkingSelector } from "../../ui/overlays/pickers/thinking-selector";
import { TreeSelector } from "../../ui/overlays/pickers/tree-selector";
import { PluginSelector } from "../../ui/overlays/plugins/selector";
import { createPluginSettingsPage } from "../../ui/overlays/plugins/settings";
import { SettingsWindow, type StatusLinePreview } from "../../ui/overlays/settings/settings";
import { type OverlayHandle, type OverlayOptions, within } from "../../ui/shell/overlays";
import { StatusBarPreview } from "../../ui/status/composer-facts";
import type { StatusLineSettings } from "../view-model/status-line/types";
import { isDebugTool } from "../../debug/menu";
import {
	bottomSheetView,
	firstOfKind,
	fullscreenMenuView,
	layerContent,
	layerDock,
	outcomeLinesView,
	REWIND_PAGE,
	successText,
	transcriptFocus,
	usageDashboardView,
} from "./selector-views";

import { cfgAdvisorSyncBacklog } from "../../advisor/settings";
import { cfgBranchSummaryEnabled } from "../../session/context-settings";
import { cfgCycleOrder, cfgDisabledProviders } from "../../config/model-settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgSessionWorktreeScope } from "../../session/settings";
import { cfgTreeFilterMode } from "../settings";
import { cfgTaskAgentModelOverrides } from "../../task/settings";
import { previewTheme } from "../../ui/theme/service";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { listThemes } from "@oh-my-pi/pi-tui/theme/loader";

/** First-use boundary for the provider auth catalog. */
async function loadProviderAuthUi() {
	const [{ PASTE_CODE_LOGIN_PROVIDERS }, oauth] = await Promise.all([
		import("@oh-my-pi/pi-ai"),
		import("@oh-my-pi/pi-ai/oauth"),
	]);
	return {
		PASTE_CODE_LOGIN_PROVIDERS,
		getOAuthProviders: oauth.getOAuthProviders,
		getOAuthCredentialProvider: oauth.getOAuthCredentialProvider,
	};
}

/** The settings screen's status line preview as status line settings. */
function statusLinePreview(preview: StatusLinePreview): Partial<StatusLineSettings> {
	return preview as Partial<StatusLineSettings>;
}

/** Keys of a select sheet go to its `picker`. */
const pickerFocus = (root: UiNode): UiNode => firstOfKind(root, "picker");

/**
 * History sizes from which a picker's first terminal paint takes about 100 ms (headless profiles:
 * a /copy or /rewind tail of 600 entries 130–220 ms, a /tree of 5,814 entries 27 ms). A smaller
 * history opens at once: a loading notice would only flash.
 */
const SLOW_TRANSCRIPT_PICKER_ENTRIES = 300;
const SLOW_TREE_PICKER_ENTRIES = 20_000;

/** The entries under `roots`, counted without recursion: a long session nests thousands deep. */
/** The session forest indexed for the rewind selector's fork questions. */
interface BranchIndex {
	readonly roots: readonly SessionTreeNode[];
	readonly byId: ReadonlyMap<string, SessionTreeNode>;
	/** The nodes with a transcript entry at or under them. */
	readonly carries: ReadonlySet<SessionTreeNode>;
}

function indexBranches(roots: readonly SessionTreeNode[]): BranchIndex {
	const byId = new Map<string, SessionTreeNode>();
	const order: SessionTreeNode[] = [];
	const stack = [...roots];
	while (stack.length > 0) {
		const node = stack.pop()!;
		byId.set(node.entry.id, node);
		order.push(node);
		stack.push(...node.children);
	}
	// Children before parents. A usage record journaled after the turn that goes on is a newer child, yet no
	// continuation.
	const carries = new Set<SessionTreeNode>();
	for (let index = order.length - 1; index >= 0; index--) {
		const node = order[index]!;
		if (isTranscriptEntry(node.entry) || node.children.some(child => carries.has(child))) carries.add(node);
	}
	return { roots, byId, carries };
}

/**
 * The branches parting from `entryId`'s turn: walking up from the entry through the entries journaled between
 * turns (reminders, model changes) to the previous transcript entry, every other child at each step that leads
 * to a transcript entry. Nearest first.
 */
function forkSiblings(index: BranchIndex, entryId: string): SessionTreeNode[] {
	const siblings: SessionTreeNode[] = [];
	let node = index.byId.get(entryId);
	while (node) {
		const parentId = node.entry.parentId;
		const parent = parentId === null ? undefined : index.byId.get(parentId);
		const level = parentId === null ? index.roots : (parent?.children ?? []);
		for (const child of level) if (child !== node && index.carries.has(child)) siblings.push(child);
		if (!parent || isTranscriptEntry(parent.entry)) break;
		node = parent;
	}
	return siblings;
}

/**
 * Alternate branches of `entryId`'s turn for the rewind selector's strip ({@link forkSiblings}), each unrolled
 * along its newest child that leads to a transcript entry (children are timestamp-ordered; a usage record
 * journaled after the turn went on is no continuation) and filtered to message entries.
 */
function siblingBranchPaths(index: BranchIndex, entryId: string): BranchVariantPath[] {
	return forkSiblings(index, entryId).map(sibling => {
		const entries: TranscriptEntry[] = [];
		let node: SessionTreeNode | undefined = sibling;
		while (node) {
			if (isTranscriptEntry(node.entry)) entries.push(node.entry);
			node = node.children.findLast(child => index.carries.has(child));
		}
		return { rootId: sibling.entry.id, entries };
	});
}

function treeSize(roots: readonly SessionTreeNode[]): number {
	let size = 0;
	const pending = [...roots];
	for (let node = pending.pop(); node; node = pending.pop()) {
		size++;
		for (const child of node.children) pending.push(child);
	}
	return size;
}

/** Menus that open at most once: a repeat request focuses the open one. */
type MenuKind =
	| "settings"
	| "model-picker"
	| "agent-model-picker"
	| "model-hub"
	| "agents-dashboard"
	| "agent-hub"
	| "usage-dashboard";

interface AgentModelTarget {
	readonly id: string;
	readonly session: AgentViewSession;
}

/** An open menu: registered when the request runs, given its overlay once the screen mounts. */
interface OpenMenu {
	handle?: OverlayHandle;
	/** The node holding the menu's keys. */
	focus?: UiNode;
}

/**
 * Return input to the current editor-slot owner: the composer, or a dialog
 * shown in its place (an approval prompt that fired while a fullscreen
 * overlay was up, issue #3349).
 */
export function focusActiveEditorArea(ctx: InteractiveModeContext): void {
	ctx.shell.focus(null);
}

type InteractivePanelRunOptions = Omit<PanelRunOptions, "onProgress" | "plan" | "session" | "signal">;

function panelPreviewDetails(preview: PanelRunPreview, request: string): string[] {
	const normalizedRequest = request.replace(/\s+/g, " ").trim();
	const requestPreview =
		normalizedRequest.length <= 160 ? normalizedRequest : `${normalizedRequest.slice(0, 157).trimEnd()}...`;
	return [
		`Role: @${preview.role.roleId} · ${preview.role.role.strategy}`,
		...preview.members.map(member => {
			const parts = [`${member.index + 1}. ${member.selector}`];
			if (member.thinking !== undefined) parts.push(`thinking ${member.thinking}`);
			if (member.persona !== undefined) parts.push(`persona ${member.persona}`);
			return parts.join(" · ");
		}),
		...(requestPreview ? [`Request: ${requestPreview}`] : []),
	];
}

function panelHasCompletedResults(result: PanelRunResult): boolean {
	return result.results.some(member => member.status === "completed");
}

export class SelectorController {
	/**
	 * Each single-instance menu from the moment it is requested until it closes,
	 * so a repeat request (typed or clicked while the first is still loading,
	 * or from a composer that stays reachable, as in Tern's native view)
	 * focuses it instead of stacking another menu on top.
	 */
	#openMenus = new Map<MenuKind, OpenMenu>();
	/** The open agent hub's handle (deep links into the open hub). */
	#agentHub: AgentHubHandle | undefined;
	/** A history picker waiting for its loading notice's frame. */
	#historyPickerOpening: Promise<void> | undefined;

	constructor(private ctx: InteractiveModeContext) {}

	/**
	 * Mount a fullscreen screen (a menu, picker or dashboard on the alternate screen). Its rows and
	 * controls answer the pointer, so it tracks clicks, hover and the wheel for its lifetime
	 * whatever `tui.mouse` says for the session underneath.
	 */
	#showScreen(view: () => JSXNode, options: OverlayOptions = {}): OverlayHandle {
		// Tern draws a menu as a sheet beside or over the session, which hides it only when modal.
		return this.ctx.shell.overlays.show(view, {
			...options,
			mouse: "any",
			blockUnderlyingFocus: !this.ctx.shell.native(),
		});
	}

	/**
	 * Mount `menu`'s screen as a primary fullscreen menu (the one modal path
	 * shared by Settings, Model Hub, Agent Hub and the dashboards). `focus`
	 * picks the node holding the keys (default: the screen); `onKey` takes keys
	 * on the layer itself, for screens that rebuild their root. The menu is
	 * released however it closes.
	 */
	#showFullscreenMenu(
		kind: MenuKind,
		menu: OpenMenu,
		view: () => JSXNode,
		options: { focus?: (screen: UiNode) => UiNode; onKey?: (key: KeyEvent) => boolean; onClose?: () => void } = {},
	): OverlayHandle {
		// Tern docks a prefs sheet beside the session when it is a direct layer child.
		const sheet = kind === "settings" && this.ctx.shell.host?.feature("aside");
		const handle = this.#showScreen(sheet ? view : () => fullscreenMenuView(kind, view(), options.onKey), {
			focus: root => {
				const screen = sheet ? root : layerContent(root);
				menu.focus = options.onKey ? root : (options.focus?.(screen) ?? screen);
				return menu.focus;
			},
			onClose: () => {
				this.#releaseMenu(kind, menu);
				options.onClose?.();
			},
		});
		menu.handle = handle;
		return handle;
	}

	/**
	 * Bring the open `kind` menu forward; true when one was open (or is still
	 * loading) and the request is handled. A menu another overlay covers is
	 * raised over it with its state intact.
	 */
	/**
	 * Apply a model pick's thinking selection (`auto`, or a concrete level other than inherit) and refresh the
	 * chrome. With `persistAuto`, an `auto` pick also becomes the configured `defaultThinkingLevel`.
	 */
	#applyPickedThinking(isAuto: boolean, concreteThinking: ThinkingLevel | undefined, persistAuto = true): void {
		if (isAuto) {
			this.ctx.session.setThinkingLevel(AUTO_THINKING, persistAuto);
		} else if (concreteThinking && concreteThinking !== ThinkingLevel.Inherit) {
			this.ctx.session.setThinkingLevel(concreteThinking);
		}
		this.ctx.statusLine.refresh();
		this.ctx.updateEditorBorderColor();
	}

	#focusOpenMenu(kind: MenuKind): boolean {
		const open = this.#openMenus.get(kind);
		if (!open) return false;
		if (open.handle && !open.handle.closed) {
			this.ctx.shell.overlays.raise(open.handle);
			this.ctx.shell.focus(open.focus ?? open.handle.node);
		}
		return true;
	}

	/** Register a new `kind` menu; pass it to {@link #releaseMenu} when it closes or fails to open. */
	#claimMenu(kind: MenuKind): OpenMenu {
		const menu: OpenMenu = {};
		this.#openMenus.set(kind, menu);
		return menu;
	}

	#releaseMenu(kind: MenuKind, menu: OpenMenu): void {
		if (this.#openMenus.get(kind) === menu) this.#openMenus.delete(kind);
	}

	/**
	 * Serialize default-role mutations with `/modelpreset switch`, which holds the
	 * same shared tail in `config/model-presets.ts` for its whole apply.
	 */
	async #acquireDefaultRoleMutation(): Promise<() => void> {
		return acquireModelRoleMutation();
	}

	async #refreshOAuthProviderAuthState(): Promise<void> {
		const { getOAuthProviders } = await loadProviderAuthUi();
		const oauthProviders = getOAuthProviders();
		await Promise.all(
			oauthProviders.map(provider =>
				this.ctx.session.modelRegistry
					.getApiKeyForProvider(provider.id, this.ctx.session.sessionId)
					.catch(() => undefined),
			),
		);
	}

	/**
	 * Restore keyboard focus to whatever currently owns the editor slot: the
	 * composer, or a hook selector/input/editor `ExtensionUiController` showed
	 * in its place — e.g. an approval prompt that fired while a fullscreen
	 * overlay was up, where the overlay's own focus restore would land on the
	 * covered composer (issue #3349).
	 */
	focusActiveEditorArea(): void {
		focusActiveEditorArea(this.ctx);
	}

	/**
	 * Show a picker in the composer's place until it calls `done`; the composer
	 * and its focus come back then. Keys go to the screen's first picker.
	 *
	 * A picker is a menu the user opened, not a question waiting on an answer: once the composer takes
	 * the keys back (in Tern, a click on its row folded under the picker) the picker closes, as a menu
	 * does on a click outside it, instead of staying open where Esc no longer reaches it.
	 */
	#showInEditorArea(build: (done: () => void) => JSXNode, focus: OverlayOptions["focus"] = pickerFocus): void {
		const done = (): void => handle.close();
		const handle = this.ctx.showEditorAreaDialog(() => build(done), { focus, onClose: () => stopDismiss() });
		const { shell, composer } = this.ctx;
		const stopDismiss = createRoot(dispose => {
			effect(() => {
				if (shell.focused() === composer.field) done();
			});
			return dispose;
		});
	}

	/**
	 * Say the history is loading before a picker that draws it: the terminal paints such a picker in
	 * one frame that takes a while on a long session, and until then the keypress showed nothing.
	 * The notice takes the composer hint's place, so nothing on screen moves.
	 */
	async #presentHistoryLoader(): Promise<void> {
		const composer = this.ctx.composer;
		const symbols = currentTheme().symbols;
		composer.setNotice([
			{ t: symbols.symbol("status.pending"), s: "accent" },
			{ t: " " },
			{ t: "Loading the session history…", s: "dim em" },
		]);
		await this.ctx.shell.nextFrame();
		// The caller opens its picker before the next frame: the notice stays on screen while that frame paints.
		composer.setNotice(undefined);
	}

	/**
	 * Open a history picker with `open`: at once, or, when the terminal renderer would take a while
	 * to paint its `slow` history, after a frame showing the loading notice. A request while one
	 * waits joins it and opens nothing of its own: the composer still holds the keys then, and a
	 * second picker would stack on the first.
	 */
	#openHistoryPicker(slow: boolean, open: () => void): Promise<void> {
		if (this.#historyPickerOpening) return this.#historyPickerOpening;
		if (!slow || this.ctx.shell.native()) {
			open();
			return Promise.resolve();
		}
		const opening = this.#presentHistoryLoader()
			.then(open)
			.finally(() => {
				this.#historyPickerOpening = undefined;
			});
		this.#historyPickerOpening = opening;
		return opening;
	}

	showSettingsSelector(): void {
		if (this.#focusOpenMenu("settings")) return;
		const menu = this.#claimMenu("settings");
		// Startup-deferred extensions bind first, so the todo backend row lists their backends.
		const themes = this.ctx.session.hasPendingDeferredExtensions
			? Promise.all([listThemes(), this.ctx.session.loadDeferredExtensions()]).then(([names]) => names)
			: listThemes();
		themes
			.then(availableThemes => {
				if (this.#openMenus.get("settings") !== menu) return;
				// Fullscreen settings editor on the alternate screen: the transcript stays untouched underneath.
				this.#showFullscreenMenu(
					"settings",
					menu,
					() =>
						SettingsWindow({
							context: {
								availableThinkingLevels: [...this.ctx.session.getAvailableThinkingLevels()],
								availableThemes,
								runtimeOptions: new Map([
									[cfgTodoBackend.id, this.#todoBackendOptions()],
									...liveDeviceSettingOptions(),
								]),
								providers: [
									...new Set(this.ctx.session.getAvailableModels().map(model => model.provider)),
								].sort((a, b) => a.localeCompare(b)),
								settings: createSettingsHost(),
								plugins: createPluginSettingsHost(getProjectDir()),
								composerPreviewStatus: {
									settings: this.ctx.statusLine.settings,
									facts: this.ctx.statusLine.facts,
								},
								model: this.ctx.session.model,
								graphics: this.ctx.shell.host?.driver.capabilities.images != null,
							},
							pluginsPage: createPluginSettingsPage,
							callbacks: {
								onChange: (id, value) => {
									this.handleSettingChange(id, value);
									// A backend offered here is registered, so it gets the current list at once. An approved
									// `cfg://` write can name one whose extension is still loading, like a config reload:
									// those get the list with the next change. The effective value decides: a project or
									// runtime layer can keep another backend selected over the global one written here.
									if (id === cfgTodoBackend.id) {
										const backend = cfgTodoBackend.get(this.ctx.session.settings);
										if (backend !== NATIVE_TODO_BACKEND) {
											this.ctx.session.extensionRunner?.syncTodoBackend(
												backend,
												this.ctx.session.getTodoPhases(),
											);
										}
									}
								},
								onThemePreview: async themeName => {
									await previewTheme(themeName);
								},
								onStatusLinePreview: preview => this.ctx.statusLine.previewSettings(statusLinePreview(preview)),
								getStatusLinePreview: () => this.#statusLinePreviewSpans(),
								describeStatusLinePreview: () => this.#statusLinePreviewView(),
								onPluginsChanged: async () => {
									const projectPath = await resolveActiveProjectRegistryPath(this.ctx.sessionManager.getCwd());
									clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
									await this.ctx.refreshSkillState();
									await this.ctx.refreshSlashCommandState();
									resetCapabilities();
								},
								onCancel: () => menu.handle?.close(),
							},
						}),
					{
						focus: screen => firstOfKind(screen, "prefs"),
						// Restore the status line to the saved settings.
						onClose: () => this.ctx.statusLine.previewSettings(undefined),
					},
				);
			})
			.catch((error: unknown) => {
				// A menu that never opened must not block the next `/settings`.
				this.#releaseMenu("settings", menu);
				throw error;
			});
	}

	/** The status line as the settings preview shows it in the terminal: the composer shape's status row. */
	#statusLinePreviewSpans(): readonly TspSpan[] {
		const row = this.ctx.statusLinePreviewRow(untrack(this.ctx.shell.size).columns);
		return row ? [{ t: row }] : [];
	}

	/** The status line with the preview settings, as a bar of its own. */
	#statusLinePreviewView(): JSXNode {
		return StatusBarPreview({ settings: this.ctx.statusLine.settings, facts: this.ctx.statusLine.facts });
	}

	/**
	 * Fullscreen `/usage` dashboard on the alternate screen (the /settings
	 * idiom): compact subscriptions grid + daily activity heatmap, with the
	 * classic full report one keypress away. Takes no transcript space.
	 */
	showUsageDashboard(reports: UsageReport[], sessionAiu?: AiuTotals): void {
		// Checked here, not before the fetch: a repeat `/usage` whose fetch lands
		// while the first dashboard is open focuses it instead of stacking a copy.
		const kind = "usage-dashboard";
		if (this.#focusOpenMenu(kind)) return;
		const authStorage = this.ctx.session.modelRegistry.authStorage;
		const dashboardData = (reports: UsageReport[]) => {
			const accounts = selectReportableAccounts(
				collectStoredAccounts(authStorage),
				provider => authStorage.usage.providerFor(provider) !== undefined,
			);
			const unavailableAccounts = collectUnreportedAccounts(reports, accounts).map(account => ({
				provider: account.provider,
				label: [accountIdentityLabel(account), usageAuthRejectedHint(account)].filter(Boolean).join(" — "),
			}));
			return { reports, unavailableAccounts };
		};
		const data = dashboardData(reports);
		if (reports.length === 0 && data.unavailableAccounts.length === 0 && sessionAiu === undefined) {
			this.ctx.showWarning("No usage data available.");
			return;
		}
		const currentProvider = this.ctx.session.model?.provider;
		const activeAccount = currentProvider
			? this.ctx.session.modelRegistry.authStorage.oauth.identity(currentProvider, this.ctx.session.sessionId)
			: undefined;
		const usageModelSelectors = this.ctx.session.getUsageReportingModelSelectors(reports);
		const menu = this.#claimMenu(kind);
		const size = this.ctx.shell.size;
		const dashboard = new UsageDashboardModel({
			...data,
			sessionAiu,
			renderDetail: (width, { reports: current, unavailableAccounts }) =>
				renderUsageReports(
					current,
					currentTheme(),
					Date.now(),
					width,
					provider => (provider === currentProvider ? activeAccount : undefined),
					usageModelSelectors,
					unavailableAccounts,
				),
			// A rejection leaves the dashboard up with "History unavailable" in place of the heatmap.
			loadActivity: async (push, signal) => {
				try {
					await loadDailyActivity(push, signal);
				} catch (error) {
					logger.warn("Usage activity history unavailable", {
						error: error instanceof Error ? error.message : String(error),
					});
					throw error;
				}
			},
			refresh: async () => {
				const refreshed = await requestUsageReports(this.ctx.session);
				return refreshed && dashboardData(refreshed);
			},
			terminalRows: () => size().rows,
			onClose: () => menu.handle?.close(),
		});
		// Keep focus on the stable layer when the dashboard rebuilds its body.
		menu.handle = this.#showScreen(
			() =>
				usageDashboardView(this.ctx.shell.native(), UsageDashboard({ model: dashboard }), key =>
					dashboard.key(key.id),
				),
			{
				onClose: () => {
					this.#releaseMenu(kind, menu);
					dashboard.close();
				},
			},
		);
	}

	showAdvisorConfigure(): void {
		const cwd = this.ctx.sessionManager.getCwd();
		const agentDir = getAgentDir() ?? getProjectDir();
		const initialScope: AdvisorConfigScope = "project";
		void (async () => {
			// "Project" scope edits the repo-root WATCHDOG.yml (the project-level file
			// discovery walks), not the launch subdir — `getProjectDir()` is only cwd.
			let projectDir = cwd;
			try {
				projectDir = vcs.repo(cwd)?.root() ?? cwd;
			} catch {
				projectDir = cwd;
			}
			const dirs = { projectDir, agentDir };
			const initialDoc = await loadWatchdogConfigFile(await resolveAdvisorConfigEditPath(initialScope, dirs));
			if (initialDoc.warnings?.length) {
				this.ctx.showWarning(`WATCHDOG.yml: ${sanitizeDisplayWarnings(initialDoc.warnings).join("; ")}`);
			}
			// Fullscreen editor on the alternate screen (the /settings idiom): the
			// overlay holds the alt buffer + mouse tracking; the transcript stays put.
			// Label the seeded implicit-default row with the actual advisor-role model
			// (NOT the first live advisor, which may be a named advisor from another scope).
			const advisorRoleSel = resolveAdvisorRoleSelection(
				this.ctx.settings,
				this.ctx.session.modelRegistry.getAvailable(),
			);
			const defaultAdvisorModel = advisorRoleSel?.model;
			const deps: AdvisorConfigDeps = {
				getAvailableModels: () => this.ctx.session.modelRegistry.getAvailable(),
				resolveModel: selector =>
					resolveModelOverride([selector], this.ctx.session.modelRegistry, this.ctx.settings).model,
				mruOrder: createModelBrowserSource(this.ctx.settings).mruOrder,
				defaultToolNames: ADVISOR_DEFAULT_TOOL_NAMES,
				externalEditor: text => {
					const command = getEditorCommand();
					return command ? this.ctx.suspend(() => openInEditor(command, text)) : Promise.resolve(null);
				},
				scopedModels: this.ctx.session.scopedModels,
				availableToolNames: this.ctx.session.getAdvisorAvailableToolNames(),
				syncBacklog: cfgAdvisorSyncBacklog.get(this.ctx.settings),
				defaultModelLabel: defaultAdvisorModel
					? `${defaultAdvisorModel.provider}/${defaultAdvisorModel.id}`
					: undefined,
			};
			const callbacks: AdvisorConfigCallbacks = {
				loadDoc: async scope => loadWatchdogConfigFile(await resolveAdvisorConfigEditPath(scope, dirs)),
				save: async (scope, doc) => {
					await saveWatchdogConfigFile(await resolveAdvisorConfigEditPath(scope, dirs), doc);
					const { count, warnings } = await this.ctx.session.reloadAdvisorConfigs();
					this.ctx.statusLine.refresh();
					if (warnings.length > 0) {
						this.ctx.showWarning(`WATCHDOG.yml: ${sanitizeDisplayWarnings(warnings).join("; ")}`);
					}
					this.ctx.showStatus(
						count > 0
							? `Saved ${scope} WATCHDOG.yml — ${count} advisor${count === 1 ? "" : "s"} active.`
							: `Saved ${scope} WATCHDOG.yml. Run /advisor on to activate the configured advisors.`,
						feedback.state,
					);
				},
				close: () => overlayHandle?.close(),
				notify: message => this.ctx.showStatus(message),
				// Scope switches happen inside the overlay; the initial file's warnings
				// were already shown above, so only newly activated files arrive here.
				warn: message => this.ctx.showWarning(message),
				stats: () => this.ctx.session.getAdvisorStats().advisors,
				getUsageReports: async () => {
					const reports = await this.ctx.session.fetchUsageReports?.();
					return reports ? collapseSharedUsageReports(reports) : null;
				},
				getQuotaLimitFilter: (provider, sessionId) => {
					const identity = this.ctx.session.modelRegistry.authStorage.oauth.identity(
						provider,
						sessionId ?? this.ctx.session.sessionId,
					);
					return identity ? (report, limit) => limitMatchesActiveAccount(report, limit, identity) : undefined;
				},
			};
			const overlayHandle = this.#showScreen(
				() =>
					fullscreenMenuView(
						"advisor-config",
						AdvisorConfigOverlay({ deps, scope: initialScope, doc: initialDoc, callbacks }),
					),
				{ focus: root => firstOfKind(root, "prefs") },
			);
		})();
	}

	showHistorySearch(): void {
		const historyStorage = this.ctx.historyStorage;
		if (!historyStorage) return;
		// The search takes the composer's place, which would close the dialog holding it.
		if (this.ctx.editorAreaDialogOpen()) return;
		// A dock form note can hold focus; the pick belongs to it, not the composer.
		const prompt = this.ctx.promptPasteTarget;
		const focused = this.ctx.shell.focused();
		const target =
			prompt && focused && (focused === prompt.node || within(focused, prompt.node)) ? prompt : this.ctx.composer;
		this.#showInEditorArea(done =>
			HistorySearch({
				source: historyStorage,
				onSelect: text => {
					done();
					target.setText(text);
				},
				onCancel: done,
				schedule: (run, ms) => {
					const timer = setTimeout(run, ms);
					return () => clearTimeout(timer);
				},
			}),
		);
	}

	/**
	 * Show the Extension Control Center dashboard.
	 * Replaces /status with a unified view of all providers and extensions.
	 */
	async showExtensionsDashboard(): Promise<void> {
		const dashboard = await ExtensionDashboardModel.create({
			runtime: createExtensionDashboardRuntime({
				cwd: getProjectDir(),
				settings: this.ctx.settings,
				extensionRoots: () => this.ctx.session.effectiveExtensionRoots,
				mcpManager: this.ctx.mcpManager,
				eventBus: this.ctx.eventBus,
				onMcpToolsChanged: tools => this.ctx.session.refreshMCPTools(tools),
				browserMcpFilterEnabled: () =>
					this.ctx.session.getEvalPreludes().some(definition => definition.name === "browser"),
			}),
			terminal: { theme: currentTheme, size: this.ctx.shell.size },
			toolSource: {
				getLiveTool: name => liveToolRecordFromSession(this.ctx.session, name),
				listLiveTools: () => listLiveToolRecords(this.ctx.session),
			},
			expandKey: this.ctx.keybindings.keysFor("app.tools.expand")[0],
			onClose: () => overlay?.close(),
		});
		// Fullscreen dashboard on the alternate screen (the /settings idiom): the transcript stays untouched underneath.
		const overlay = this.#showScreen(
			() => fullscreenMenuView("extensions", ExtensionDashboard({ model: dashboard })),
			{ focus: layerContent, onClose: () => dashboard.dispose() },
		);
	}

	/**
	 * Fullscreen git UI on the alternate screen (the /models idiom): split
	 * diff viewer, staging sidebar, and commit composer. Resolves focus back
	 * to the editor when the user closes it.
	 */
	async showGitTui(revision?: string): Promise<void> {
		try {
			await showGitOverlay(this.ctx.shell, {
				cwd: getProjectDir(),
				revision,
				usageLedger: this.ctx.sessionManager,
			});
		} catch (error) {
			this.ctx.showStatus(error instanceof Error ? error.message : String(error));
		}
		this.focusActiveEditorArea();
	}

	/**
	 * Fullscreen agents hub on the alternate screen (the /models idiom): scope
	 * sidebar, agent rows, and chip strips that dive into the model browser.
	 */
	async showAgentsDashboard(): Promise<void> {
		if (this.#focusOpenMenu("agents-dashboard")) return;
		const menu = this.#claimMenu("agents-dashboard");
		const activeModel = this.ctx.session.model;
		const activeModelPattern = activeModel ? `${activeModel.provider}/${activeModel.id}` : undefined;
		const defaultModelPattern = this.ctx.settings.getModelRole("default");
		const deps = createAgentsHubDeps(
			getProjectDir(),
			this.ctx.settings,
			this.ctx.session.modelRegistry,
			() => this.ctx.session.effectiveExtensionRoots,
			activeModelPattern,
			defaultModelPattern,
			model => this.ctx.session.effectiveServiceTier(model),
		);
		const size = this.ctx.shell.size;
		let hub: AgentsHubHandle | undefined;
		const handle = this.#showFullscreenMenu(
			"agents-dashboard",
			menu,
			() =>
				AgentsHub({
					deps,
					rows: () => size().rows,
					onCancel: () => menu.handle?.close(),
					ref: instance => {
						hub = instance;
					},
				}),
			// The hub swaps its root (picker ↔ card): keys go through the layer, not a node it replaces.
			{ onKey: key => hub?.onKey(key) ?? false },
		);
		try {
			await hub?.reload();
		} catch (error) {
			// A dashboard that never loaded must not block the next `/agents`.
			handle.close();
			throw error;
		}
	}

	/** `todo.backend` choices: `Native`, then every backend an enabled extension registered. */
	#todoBackendOptions(): SubmenuOption[] {
		const options: SubmenuOption[] = [
			{ value: NATIVE_TODO_BACKEND, label: "Native", description: "Keep the todo list in the session only" },
		];
		for (const [id, { definition }] of this.ctx.session.extensionRunner?.getTodoBackends() ?? []) {
			options.push({ value: id, label: definition.label ?? id, description: definition.description });
		}
		return options;
	}

	/**
	 * Apply the side effects of a setting change the user made in this process
	 * (settings selector, approved `cfg://` writes); the value is already stored.
	 * Only `defaultThinkingLevel` needs this: it also switches the live session,
	 * which config reloads and parent-session writes must not do. Every other
	 * setting applies through handle listeners owned by the session and InteractiveMode.
	 */
	handleSettingChange(id: string, value: unknown): void {
		if (id !== cfgDefaultThinkingLevel.id || typeof value !== "string") return;
		const level = parseConfiguredThinkingLevel(value);
		if (level === undefined || level === this.ctx.session.configuredThinkingLevel()) return;
		this.ctx.session.setThinkingLevel(level);
	}

	/**
	 * Open a model selector. A focused subagent always gets the session-only
	 * picker: the hub assigns roles for the main session and future spawns,
	 * not the agent being viewed.
	 */
	showModelSelector(options?: { temporaryOnly?: boolean }): void {
		if (options?.temporaryOnly || this.ctx.focusedAgentId) {
			this.#showModelPicker();
			return;
		}
		this.#showModelHub({});
	}

	/** Switch explicitly addressed agents without changing the displayed session or its configured roles. */
	showAgentModelPicker(targets: readonly AgentModelTarget[]): void {
		if (targets.length === 0) return;
		this.#showModelPicker(targets.map(({ id, session }) => ({ id, session })));
	}

	/**
	 * Builds what the first alt+p reads ahead of it, in background slices
	 * ({@link prewarmModelPicker}), once the startup model discovery settled:
	 * composing the catalog earlier would make each discovery land recompose it.
	 */
	async warmModelPicker(signal: AbortSignal): Promise<void> {
		const registry = this.ctx.session.modelRegistry;
		await registry.awaitInitialBackgroundRefresh(signal);
		if (signal.aborted) return;
		const viewed = this.ctx.viewSession;
		await prewarmModelPicker({
			source: createModelBrowserSource(this.ctx.settings, model => viewed.effectiveServiceTier(model)),
			registry,
			scopedModels: this.ctx.session.scopedModels.map(entry => entry.model),
			currentContextTokens: viewed.getContextUsage()?.tokens ?? 0,
			signal,
		});
	}

	/**
	 * Saved-role picker shown when a standard `/panel` invocation omits `@role`
	 * and no default role is configured. Resolves with the picked role id, or
	 * `undefined` on cancel; settles exactly once.
	 */
	showPanelRolePicker(settings: PanelSettings): Promise<string | undefined> {
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		const dialog = this.ctx.showEditorAreaDialog(
			() =>
				PanelRolePicker({
					roles: settings.roles,
					defaultRole: settings.defaultRole,
					onSelect: roleId => {
						resolve(roleId);
						dialog.close();
					},
					onCancel: () => dialog.close(),
				}),
			{ focus: pickerFocus, onClose: () => resolve(undefined) },
		);
		return promise;
	}

	/**
	 * Review a resolved lineup before dispatch, then keep one compact status
	 * line current until all members settle or are aborted.
	 */
	async runPanelWithConfirmation(options: InteractivePanelRunOptions): Promise<PanelRunResult | undefined> {
		const plan = this.ctx.session.preparePanelRun(options);
		const { preview } = plan;
		const approved = await this.#showPanelConfirmation({
			title: "Run panel?",
			details: panelPreviewDetails(preview, options.request),
			confirmLabel: `Run ${preview.members.length}-member panel`,
			cancelLabel: "Cancel",
		});
		if (!approved) return undefined;

		const progress = new Map<string, Pick<AgentProgress, "status">>();
		this.ctx.showStatus(formatPanelProgress(preview.members.length, progress));
		const result = await this.ctx.session.runPanel({
			...options,
			plan,
			onProgress: update => {
				progress.set(update.id, { status: update.status });
				this.ctx.showStatus(formatPanelProgress(preview.members.length, progress));
			},
		});
		this.ctx.showStatus(formatPanelCompletionStatus(result));

		if (result.cancelled) {
			if (!panelHasCompletedResults(result)) {
				this.ctx.showStatus("Panel cancelled before any member completed.");
				return undefined;
			}
			if (!(await this.#confirmPartialPanelSynthesis(result))) {
				this.ctx.showStatus("Panel partial synthesis discarded.");
				return undefined;
			}
		}
		return result;
	}

	#showPanelConfirmation(options: Omit<PanelConfirmationOptions, "onConfirm" | "onCancel">): Promise<boolean> {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const dialog = this.ctx.showEditorAreaDialog(
			() =>
				PanelConfirmation({
					...options,
					onConfirm: () => {
						resolve(true);
						dialog.close();
					},
					onCancel: () => dialog.close(),
				}),
			{ focus: pickerFocus, onClose: () => resolve(false) },
		);
		return promise;
	}

	#confirmPartialPanelSynthesis(result: PanelRunResult): Promise<boolean> {
		const completed = result.results.filter(member => member.status === "completed").length;
		const failed = result.results.filter(member => member.status === "failed").length;
		const aborted = result.results.filter(member => member.status === "aborted").length;
		return this.#showPanelConfirmation({
			title: "Panel cancelled",
			details: [
				`${completed} completed · ${failed} failed · ${aborted} aborted`,
				"Use the retained completed results for a partial synthesis?",
			],
			confirmLabel: "Synthesize partial results",
			cancelLabel: "Discard partial results",
		});
	}

	/**
	 * Fullscreen one-off panel lineup builder (`/panel lineup <answer|plan>
	 * <request>`). The component hands its parsed ephemeral role to the host;
	 * the host closes the builder and presents the same resolved-lineup review
	 * that saved roles use before any member is dispatched.
	 */
	showPanelLineupBuilder(taskMode: PanelTaskMode, request: string): Promise<PanelRunResult | undefined> {
		let panelSettings: PanelSettings;
		try {
			panelSettings = parsePanelSettings(cfgPanel.get(this.ctx.settings));
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return Promise.resolve(undefined);
		}
		const { promise, resolve } = Promise.withResolvers<PanelRunResult | undefined>();
		let submitted = false;
		const overlay = this.ctx.shell.overlays.show(
			() =>
				fullscreenMenuView(
					"panel-lineup",
					PanelLineupBuilder({
						deps: {
							modelRegistry: this.ctx.session.modelRegistry,
							settings: this.ctx.settings,
							scopedModels: this.ctx.session.scopedModels,
						},
						context: { panelSettings, taskMode, request },
						callbacks: {
							onSubmit: async role => {
								if (overlay.closed) return;
								submitted = true;
								overlay.close();
								try {
									resolve(await this.runPanelWithConfirmation({ taskMode, request, ephemeralRole: role }));
								} catch (error) {
									this.ctx.showError(error instanceof Error ? error.message : String(error));
									resolve(undefined);
								}
							},
							onAbort: () => this.ctx.session.abortPanel(),
							onClose: () => overlay.close(),
							notify: message => this.ctx.showStatus(message),
						},
					}),
				),
			{
				focus: layerContent,
				mouse: "click",
				onClose: () => {
					if (!submitted) resolve(undefined);
				},
			},
		);
		return promise;
	}

	/**
	 * Fullscreen explicit-save panel persona editor (`/panel personas`). Raw
	 * current personas (valid or not) are handed to the editor unfiltered so
	 * malformed entries stay inspectable/deletable until saved away. Save
	 * persists only `{ ...existingPanel, personas: next }`, leaving `roles`
	 * and `defaultRole` untouched.
	 */
	showPanelPersonaEditor(): void {
		const existingPanel = cfgPanel.get(this.ctx.settings);
		const overlay = this.ctx.shell.overlays.show(
			() =>
				fullscreenMenuView(
					"panel-personas",
					PanelPersonaEditor({
						personas: existingPanel.personas,
						callbacks: {
							save: next => {
								// The editor preserves raw entries that remain quarantined.
								cfgPanel.set(this.ctx.settings, {
									...existingPanel,
									personas: next as Readonly<Record<string, PanelPersona>>,
								});
							},
							close: () => overlay.close(),
							notify: message => this.ctx.showStatus(message),
						},
					}),
				),
			{ focus: root => firstOfKind(root, "picker", "input", "editor"), mouse: "click" },
		);
	}

	/**
	 * Session-only model switch (`/switch <selector>`, `/model <selector>`) for the viewed session:
	 * applies the resolved model without persisting it, like a pick in the alt+p picker.
	 * A `speed` sets the main session's tier once the switch lands, like `/fast` does.
	 * Failures surface as status errors.
	 */
	async switchSessionModel(model: Model, thinkingLevel?: ConfiguredThinkingLevel, speed?: ModelSpeed): Promise<void> {
		if (speed && this.ctx.focusedAgentId) {
			this.ctx.showError(`A :${speed} suffix sets the main session's service tier; unfocus the subagent first.`);
			return;
		}
		try {
			await this.#applySessionModel(model, `${model.provider}/${model.id}`, thinkingLevel);
			if (speed) {
				this.ctx.session.setModelSpeed(speed);
				this.ctx.statusLine.refresh();
			}
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/**
	 * Apply a session-only model to the viewed session: update agent state but
	 * never persist to settings. The switch lands at once, even when the target
	 * cannot hold the transcript: the target's own pre-prompt maintenance brings
	 * the context down before its first request — the deferred model-switch pass
	 * (`compaction.idleMethodOrder`, spotlight → shake by default, previewed in
	 * the composer), then the threshold pass.
	 */
	async #applySessionModel(
		model: Model,
		selector: string,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
	): Promise<void> {
		const focusedAgentId = this.ctx.focusedAgentId;
		// Without a slider level, the session's level carries over (clamped to the model).
		await this.ctx.viewSession.setModelTemporary(model, thinkingLevel);
		this.ctx.statusLine.refresh();
		this.ctx.updateEditorBorderColor();
		if (focusedAgentId) {
			this.ctx.showStatus(`Agent ${focusedAgentId} model: ${selector}`, feedback.state);
			return;
		}
		const roleSelectorHint = actionKey("app.model.select", this.ctx.keybindings) || formatKeyHint("alt+m");
		this.ctx.showStatus(
			`Session-only model: ${selector}. Use ${roleSelectorHint} or /model for roles.`,
			feedback.state,
		);
	}

	/**
	 * Compact session-only model picker (alt+p / `/switch`): a floating
	 * bottom-anchored overlay over the transcript. The current model is
	 * highlighted and preselected; a leading `@` searches ctrl+p quick roles.
	 */
	#showModelPicker(targets?: readonly AgentModelTarget[]): void {
		const menuKind = targets ? "agent-model-picker" : "model-picker";
		if (targets) {
			this.#openMenus.get("model-picker")?.handle?.close();
			this.#openMenus.get(menuKind)?.handle?.close();
		} else {
			if (this.#focusOpenMenu(menuKind)) return;
			this.#openMenus.get("agent-model-picker")?.handle?.close();
		}
		const viewed = targets?.[0]?.session ?? this.ctx.viewSession;
		const currentContextTokens =
			targets?.reduce((max, { session }) => Math.max(max, session.getContextUsage()?.tokens ?? 0), 0) ??
			viewed.getContextUsage()?.tokens ??
			0;
		const current = viewed.model;
		const quickRoleOrder = targets ? [] : cfgCycleOrder.get(this.ctx.settings);
		const quickRoleCycle = targets ? undefined : viewed.getRoleModelCycle(quickRoleOrder);
		const currentSelector =
			current && (!targets || targets.every(({ session }) => routedModelsAreEqual(session.model, current)))
				? `${current.provider}/${current.id}`
				: undefined;
		// Preselect the effective Task model in task mode: the configured override,
		// else the session model (the bundled task agent inherits it by default).
		const taskOverride = targets ? undefined : cfgTaskAgentModelOverrides.get(this.ctx.settings).task;
		const taskSelector = (Array.isArray(taskOverride) ? taskOverride[0] : taskOverride) ?? currentSelector;
		const menu = this.#claimMenu(menuKind);
		const done = () => {
			if (this.#openMenus.get(menuKind) !== menu) return;
			menu.handle?.close();
			this.focusActiveEditorArea();
		};
		const isCurrent = () => this.#openMenus.get(menuKind) === menu;
		// One pick per target: an Enter repeated while that pick applies is dropped, but a
		// pick of a different model or role made meanwhile queues behind it, so a slower
		// earlier apply can never resolve after and overwrite a newer pick; a queued pick
		// that a newer one supersedes is dropped before it applies.
		let pickInFlightKey: string | null = null;
		let latestPickId = 0;
		let pickQueue: Promise<void> = Promise.resolve();
		/** Run `apply` for the pick keyed `key` once earlier picks settle; `isLatest` tells whether a newer pick came since. */
		const queuePick = async (key: string, apply: (isLatest: () => boolean) => Promise<void>): Promise<void> => {
			if (!isCurrent() || pickInFlightKey === key) return;
			pickInFlightKey = key;
			const pickId = ++latestPickId;
			const prev = pickQueue;
			const { promise, resolve: release } = Promise.withResolvers<void>();
			pickQueue = promise;
			try {
				await prev;
				// A closed picker never applies, and a newer pick supersedes this one.
				if (!isCurrent() || pickId !== latestPickId) return;
				await apply(() => pickId === latestPickId);
			} catch (error) {
				this.ctx.showError(error instanceof Error ? error.message : String(error));
			} finally {
				if (pickId === latestPickId) pickInFlightKey = null;
				release();
			}
		};
		const source = createModelBrowserSource(this.ctx.settings, model =>
			targets && targets.length > 1 ? undefined : viewed.effectiveServiceTier(model),
		);
		const size = this.ctx.shell.size;
		const callbacks: ModelPickerProps["callbacks"] = {
			onPick: (model, selector, { thinkingLevel, speed }) =>
				queuePick(`model:${selector}:${thinkingLevel ?? ""}:${speed ?? ""}`, async isLatest => {
					if (targets) {
						const options = speed ? { speed } : undefined;
						const errors = await Promise.all(
							targets.map(async ({ id, session }) => {
								try {
									await session.setModelTemporary(model, thinkingLevel, options);
								} catch (error) {
									return `Agent ${id}: ${errorMessage(error)}`;
								}
							}),
						);
						if (isCurrent()) {
							this.ctx.statusLine.refresh();
							this.ctx.updateEditorBorderColor();
						}
						const failures = errors.filter(error => error !== undefined);
						if (failures.length > 0) throw new Error(failures.join("\n"));
					} else {
						await this.#applySessionModel(model, selector, thinkingLevel);
					}
					if (isLatest()) done();
				}),
			onPickRole: targets
				? undefined
				: entry =>
						queuePick(`role:${entry.role}`, async isLatest => {
							await this.ctx.viewSession.applyRoleModel(entry);
							this.ctx.statusLine.refresh();
							this.ctx.updateEditorBorderColor();
							this.ctx.showModelCycleTrack(
								quickRoleOrder.map(role => ({ label: role })),
								quickRoleOrder.indexOf(entry.role),
							);
							if (isLatest()) done();
						}),
			onPickTask: targets
				? undefined
				: (_model, selector) => {
						if (!isCurrent()) return;
						// Session-only: layer the Task override onto the runtime settings
						// layer so it is never persisted, mirroring the session-model pick.
						cfgTaskAgentModelOverrides.override(this.ctx.settings, {
							...cfgTaskAgentModelOverrides.get(this.ctx.settings),
							task: selector,
						});
						this.ctx.showStatus(
							`Task subagent model (session-only): ${selector}. Use /agents to persist.`,
							feedback.state,
						);
						done();
					},
			onKeepThinking: targets
				? undefined
				: level => {
						if (!isCurrent() || level === viewed.configuredThinkingLevel()) return;
						viewed.setThinkingLevel(level);
						this.ctx.statusLine.refresh();
						this.ctx.updateEditorBorderColor();
					},
			onCatalogRefreshed: targets
				? undefined
				: async () => {
						await this.ctx.session.refreshScopedModels();
						return this.ctx.session.scopedModels;
					},
			onCancel: done,
		};
		const options: ModelPickerProps["options"] = {
			agentTargets: targets?.length,
			currentContextTokens,
			currentSelector,
			taskModeKeys: targets ? undefined : this.ctx.keybindings.keysFor("app.model.selectTemporary"),
			taskSelector,
			quickRoles: quickRoleCycle?.models,
			quickRoleOrder,
			currentQuickRole: quickRoleCycle?.models[quickRoleCycle.currentIndex]?.role,
			// The level the session runs at, auto's resolved effort once a turn settles it (as the
			// status line shows); an untouched slider still carries the selection, auto included.
			thinkingLevelFor: () => {
				const level = viewed.autoResolvedThinkingLevel() ?? viewed.configuredThinkingLevel();
				return !targets ||
					targets.every(
						({ session }) =>
							session === viewed ||
							(session.autoResolvedThinkingLevel() ?? session.configuredThinkingLevel()) === level,
					)
					? level
					: undefined;
			},
		};
		menu.handle = this.ctx.shell.overlays.show(
			() => {
				const picker = ModelPicker({
					source,
					registry: this.ctx.session.modelRegistry,
					scopedModels: this.ctx.session.scopedModels,
					callbacks,
					options,
					terminalRows: () => size().rows,
				});
				// Tern's picker is the sheet: its composer anchor is measured from the layer.
				// Only the terminal renderer needs a bottom overlay to place the rows.
				return this.ctx.shell.native() ? picker : bottomSheetView(menuKind, picker);
			},
			{
				focus: root => {
					menu.focus = firstOfKind(root, "picker");
					return menu.focus;
				},
				onClose: () => this.#releaseMenu(menuKind, menu),
			},
		);
	}

	/**
	 * Fullscreen model hub on the alternate screen (the /settings idiom): the
	 * overlay enables mouse tracking for its lifetime and the transcript stays
	 * untouched underneath. `initialProviderId` preselects a provider's sidebar
	 * entry — used when reopening the hub after a /login round-trip.
	 */
	#showModelHub(hubOptions: { initialProviderId?: string }): void {
		if (this.#focusOpenMenu("model-hub")) return;
		const menu = this.#claimMenu("model-hub");
		let closed = false;
		const done = () => {
			// Re-entrant guard: cancel paths (Esc, login forward) may race;
			// the overlay must close exactly once.
			if (closed) return;
			closed = true;
			menu.handle?.close();
		};
		let hub: ModelHubState | undefined;
		const source = createModelBrowserSource(this.ctx.settings, model => this.ctx.session.effectiveServiceTier(model));
		const roleLabel = (role: string): string => {
			const info = source.getRoleInfo(role);
			return info.tag ?? info.name;
		};
		const callbacks: ModelHubProps["callbacks"] = {
			onAssign: async (model, role, thinkingLevel, selector, scope?: ModelRoleSelectionScope) => {
				const releaseDefaultMutation = role === "default" ? await this.#acquireDefaultRoleMutation() : undefined;
				const configuredStorage = source.modelRoleStorage;
				const targetScope = configuredStorage === "project" ? (scope ?? "project") : configuredStorage;
				const selectorValue = selector ?? `${model.provider}/${model.id}`;
				const scopeLabel =
					configuredStorage === "project" ? `${targetScope === "project" ? "Project" : "Global"} ` : "";
				const defaultStatusLabel = configuredStorage === "project" ? `${scopeLabel}default` : "Default";
				const isAuto = thinkingLevel === AUTO_THINKING;
				const concreteThinking = isAuto || thinkingLevel === undefined ? undefined : thinkingLevel;
				try {
					if (targetScope === "session") {
						// Keep `:auto` on the session selector, never in shared `defaultThinkingLevel`.
						if (role === "default") {
							const { switched } = await this.ctx.session.setModel(model, role, {
								selector,
								thinkingLevel: isAuto ? ThinkingLevel.Inherit : concreteThinking,
								persist: false,
							});
							if (!switched) return false;
							this.#applyPickedThinking(isAuto, concreteThinking, false);
						}
						editSessionModelRole(
							this.ctx.settings,
							this.ctx.session,
							role,
							formatModelSelectorValue(selectorValue, thinkingLevel),
						);
						this.ctx.showStatus(
							`${roleLabel(role)} model: ${selector ?? model.id} (this session)`,
							feedback.state,
						);
						return true;
					}
					if (role === "default") {
						// `auto` on the default role configures the active session. Other roles
						// persist an explicit `:auto` suffix and must not mutate the current model.
						const effectiveProvenance = this.ctx.settings.getModelRoleProvenance("default");
						const shadowedGlobal =
							configuredStorage === "project" &&
							targetScope === "global" &&
							(effectiveProvenance === "project" ||
								effectiveProvenance === "overlay" ||
								(effectiveProvenance === "runtime" &&
									this.ctx.settings.isProjectModelRoleRuntimeOverrideActive("default")));
						const shadowedProject =
							configuredStorage === "project" && targetScope === "project" && effectiveProvenance === "overlay";
						if (shadowedGlobal) {
							this.ctx.settings.setModelRole(
								"default",
								formatModelSelectorValue(selectorValue, concreteThinking),
							);
							if (isAuto) {
								cfgDefaultThinkingLevel.set(this.ctx.settings, AUTO_THINKING);
							}
						} else if (shadowedProject) {
							this.ctx.settings.setProjectModelRole(
								"default",
								formatModelSelectorValue(selectorValue, concreteThinking),
							);
							if (isAuto) {
								cfgDefaultThinkingLevel.set(this.ctx.settings, AUTO_THINKING);
							}
						} else {
							const { switched } = await this.ctx.session.setModel(model, role, {
								selector,
								thinkingLevel: isAuto ? ThinkingLevel.Inherit : concreteThinking,
								persist: targetScope === "global",
							});
							if (!switched) return false;
							if (targetScope === "project") {
								this.ctx.settings.setProjectModelRole(
									"default",
									formatModelSelectorValue(selectorValue, concreteThinking),
								);
							}
							this.#applyPickedThinking(isAuto, concreteThinking);
						}
						this.ctx.showStatus(`${defaultStatusLabel} model: ${selector ?? model.id}`, feedback.state);
					} else {
						// Other roles (smol, slow, custom): update settings, not the current model.
						const modelRoleValue = formatModelSelectorValue(selectorValue, thinkingLevel);
						if (targetScope === "project") {
							this.ctx.settings.setProjectModelRole(role, modelRoleValue);
						} else {
							this.ctx.settings.setModelRole(role, modelRoleValue);
						}
						this.ctx.showStatus(`${scopeLabel}${roleLabel(role)} model: ${selector ?? model.id}`, feedback.state);
					}
					return true;
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return false;
				} finally {
					releaseDefaultMutation?.();
					hub?.refreshAfterExternalMutation();
				}
			},
			onUnassign: async (role, scope?: ModelRoleSelectionScope) => {
				const releaseDefaultMutation = role === "default" ? await this.#acquireDefaultRoleMutation() : undefined;
				const configuredStorage = source.modelRoleStorage;
				const targetScope = configuredStorage === "project" ? (scope ?? "project") : configuredStorage;
				const scopeLabel =
					configuredStorage === "project" ? `${targetScope === "project" ? "Project" : "Global"} ` : "";
				try {
					if (targetScope === "session") {
						editSessionModelRole(this.ctx.settings, this.ctx.session, role, undefined);
						this.ctx.showStatus(`${roleLabel(role)} role cleared (this session)`, feedback.state);
						return;
					}
					const previousEffectiveRoleValue =
						role === "default" ? this.ctx.settings.getModelRole("default") : undefined;
					if (targetScope === "project") {
						this.ctx.settings.clearProjectModelRole(role);
					} else {
						this.ctx.settings.setModelRole(role, undefined);
					}
					this.ctx.showStatus(
						`${scopeLabel}${roleLabel(role)} role cleared — auto-selection applies`,
						feedback.state,
					);
					// Clearing either persisted scope can also remove a captured
					// runtime override. When that changes the effective default, or
					// the live session runs a different model than it (an earlier
					// in-session pick that a project role shadows), resolve the
					// exposed persisted layer and switch the live session without
					// writing it back to global settings. Overlay and runtime
					// provenance remain authoritative and session-neutral.
					if (role === "default") {
						const fallbackRoleValue = this.ctx.settings.getModelRole("default");
						const fallbackProvenance = this.ctx.settings.getModelRoleProvenance("default");
						const exposesPersistedFallback = fallbackProvenance === "project" || fallbackProvenance === "global";
						if (fallbackRoleValue && exposesPersistedFallback) {
							const session = this.ctx.session;
							const resolved = resolveModelRoleValue(fallbackRoleValue, roleModelCandidates(session), {
								settings: this.ctx.settings,
							});
							const liveDiffers = !routedModelsAreEqual(session.model, resolved.model);
							if (resolved.model && (fallbackRoleValue !== previousEffectiveRoleValue || liveDiffers)) {
								const fallbackModel = resolved.model;
								const isAuto = resolved.thinkingLevel === AUTO_THINKING;
								let concreteThinking = concreteThinkingLevel(resolved.thinkingLevel);
								let isAutoFromDefault = false;
								if (!resolved.explicitThinkingLevel && !concreteThinking) {
									const defaultLevel = parseConfiguredThinkingLevel(
										cfgDefaultThinkingLevel.get(this.ctx.settings),
									);
									if (defaultLevel === AUTO_THINKING) {
										isAutoFromDefault = true;
									} else if (defaultLevel) {
										concreteThinking = defaultLevel;
									}
								}
								const effectiveIsAuto = isAuto || isAutoFromDefault;
								const { switched } = await this.ctx.session.setModel(fallbackModel, "default", {
									persist: false,
									thinkingLevel: effectiveIsAuto
										? ThinkingLevel.Inherit
										: (concreteThinking ?? ThinkingLevel.Inherit),
								});
								if (!switched) return;
								this.#applyPickedThinking(effectiveIsAuto, concreteThinking);
								this.ctx.showStatus(
									`Default model: ${fallbackModel.provider}/${fallbackModel.id}`,
									feedback.state,
								);
							}
						}
					}
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					releaseDefaultMutation?.();
					hub?.refreshAfterExternalMutation();
				}
			},
			onFallbackChainChange: (role, chain) => {
				try {
					cfgRetryFallbackChains.setEntry(this.ctx.settings, role, chain.length > 0 ? chain : undefined);
					const label = roleLabel(role);
					this.ctx.showStatus(
						chain.length > 0 ? `${label} fallbacks: ${chain.join(" → ")}` : `${label} fallbacks cleared`,
						feedback.state,
					);
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
			},

			onLoginRequest: providerId => {
				done();
				void this.#loginThenReopenModelHub(providerId);
			},
			onManageAccess: url => openPath(url),
			onPickProviderIcon: providerId => this.#showProviderIconSelector(providerId),
			onCatalogRefreshed: async () => {
				await this.ctx.session.refreshScopedModels();
				return this.ctx.session.scopedModels;
			},
			onCycleOrderChange: order => {
				try {
					cfgCycleOrder.set(this.ctx.settings, order);
					this.ctx.showStatus(
						order.length > 0 ? `Quick-switch cycle: ${order.join(" → ")}` : "Quick-switch cycle cleared",
						feedback.state,
					);
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
			},
			onCompactionPointChange: (model, input, confirmed) => {
				try {
					const update = setModelCompactionPoint(this.ctx.settings, model, input, {
						tiers: this.ctx.session.modelRegistry.contextWindowTiers(model),
						confirmed,
					});
					if (update.kind === "confirm") return update;
					const { described, summary } = update;
					this.ctx.showStatus(
						`Compaction limit for ${model.provider}/${model.id}: ${described}${summary ? ` · ${summary}` : ""}`,
						feedback.state,
					);
					this.ctx.statusLine.refresh();
					// The entry can move the model between window tiers; the open hub's
					// rows are a pre-rebuild snapshot until the catalog rebuild settles.
					// The settings listener's own reapply coalesces onto this one.
					void this.ctx.session.modelRegistry
						.reapplyModelPolicies()
						.then(() => {
							if (!closed) hub?.refreshAfterExternalMutation();
						})
						.catch(error =>
							logger.warn("model hub refresh after compaction point failed", { error: String(error) }),
						);
					return undefined;
				} catch (error) {
					return { kind: "error", message: error instanceof Error ? error.message : String(error) };
				}
			},
			previewCompactionPoint: (model, input) =>
				previewModelCompactionPoint(
					this.ctx.settings,
					model,
					input,
					this.ctx.session.modelRegistry.contextWindowTiers(model),
				),
			onSavePreset: name => {
				try {
					const { message, shadowed } = saveSessionModelPreset(this.ctx.settings, this.ctx.session, name);
					if (shadowed) this.ctx.showWarning(message);
					else this.ctx.showStatus(message, feedback.state);
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
			},
			onSwitchPreset: async name => {
				try {
					const result = await applyModelPreset(this.ctx.settings, this.ctx.session, name);
					const message = formatModelPresetSwitch(name, result);
					if (result.kind === "switched") {
						this.ctx.statusLine.refresh();
						this.ctx.updateEditorBorderColor();
						this.ctx.showStatus(message, feedback.state);
					} else {
						this.ctx.showWarning(message);
					}
				} catch (error) {
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				} finally {
					hub?.refreshAfterExternalMutation();
				}
			},
			onCancel: () => done(),
		};
		const size = this.ctx.shell.size;
		this.#showFullscreenMenu(
			"model-hub",
			menu,
			() =>
				ModelHub({
					source,
					registry: this.ctx.session.modelRegistry,
					scopedModels: this.ctx.session.scopedModels,
					callbacks,
					options: {
						initialProviderId: hubOptions.initialProviderId,
						currentSelector: () => {
							const model = this.ctx.session.model;
							return model ? `${model.provider}/${model.id}` : undefined;
						},
					},
					terminalRows: () => size().rows,
					terminalColumns: () => size().columns,
					onState: state => {
						hub = state;
					},
				}),
			{ onClose: () => (closed = true) },
		);
	}

	/**
	 * The icon sheet over the model hub (Tern): saves the pick to models.yml as
	 * `providerIcons.<id>`; every picker shows the new mark at once.
	 */
	#showProviderIconSelector(providerId: string): void {
		const registry = this.ctx.session.modelRegistry;
		const configPath = registry.modelsConfigPath();
		const handle = this.ctx.shell.overlays.show(() =>
			ProviderIconSheet({
				providerId,
				current: configuredProviderIconValue(providerId),
				choosePicture: () => this.#choosePicture(),
				onSave: choice => {
					handle.close();
					const name = providerDisplayName(providerId);
					saveProviderIcon(configPath, providerId, choice).then(
						() =>
							this.ctx.showStatus(
								choice.kind === "default" ? `${name} icon reset` : `${name} icon saved`,
								feedback.state,
							),
						error => this.ctx.showError(`Could not set the ${name} icon: ${errorMessage(error)}`),
					);
				},
				onCancel: () => handle.close(),
			}),
		);
	}

	/** A picture file from the desktop's dialog, else (over SSH, no display) from the in-terminal browser. */
	async #choosePicture(): Promise<string | undefined> {
		const dialog = await chooseFile({ title: "Choose a picture", label: "Pictures", extensions: PICTURE_EXTENSIONS });
		if (dialog.kind === "picked") return dialog.path;
		if (dialog.kind === "cancelled") return undefined;
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		const handle = this.ctx.shell.overlays.show(
			() =>
				PictureBrowser({
					cwd: this.ctx.sessionManager.getCwd(),
					onPick: file => {
						resolve(file);
						handle.close();
					},
					onCancel: () => handle.close(),
				}),
			{ focus: pickerFocus, onClose: () => resolve(undefined) },
		);
		return promise;
	}

	/** /login round-trip for a locked provider; reopen the hub on that provider only after a successful login. */
	async #loginThenReopenModelHub(providerId: string): Promise<void> {
		const succeeded = await this.#handleOAuthLogin(providerId);
		if (succeeded) {
			this.#showModelHub({ initialProviderId: providerId });
		}
	}

	async showPluginSelector(mode: "install" | "uninstall" = "install"): Promise<void> {
		const mgr = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath: (await resolveActiveProjectRegistryPath(getProjectDir())) ?? undefined,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: clearPluginRootsAndCaches,
		});

		const [marketplaces, installed] = await Promise.all([mgr.listMarketplaces(), mgr.listInstalledPlugins()]);
		const installedIds = new Set(installed.map(p => p.id));

		if (mode === "uninstall") {
			// Show only installed plugins for uninstall
			const items = installed.map(p => {
				const entry = p.entries[0];
				const atIdx = p.id.lastIndexOf("@");
				const pluginName = atIdx > 0 ? p.id.slice(0, atIdx) : p.id;
				const mkt = atIdx > 0 ? p.id.slice(atIdx + 1) : "unknown";
				return {
					plugin: { name: pluginName, version: entry?.version, description: undefined as string | undefined },
					marketplace: mkt,
					scope: p.scope,
				};
			});
			this.#showInEditorArea(done =>
				PluginSelector({
					marketplaceCount: marketplaces.length,
					plugins: items,
					installedIds: new Set(),
					callbacks: {
						onSelect: async (name, marketplace, scope) => {
							done();
							const pluginId = `${name}@${marketplace}`;
							try {
								const uninstall = mgr.uninstallPlugin(pluginId, scope);
								this.ctx.showStatus(`Uninstalling ${pluginId}…`, { until: uninstall });
								await uninstall;
								this.ctx.showStatus(`Uninstalled ${pluginId}`);
							} catch (err) {
								this.ctx.showWarning(`Uninstall failed: ${err}`);
							}
						},
						onCancel: done,
					},
				}),
			);
			return;
		}

		// Install mode: show all available plugins from all marketplaces
		const allPlugins: Array<{
			plugin: { name: string; version?: string; description?: string };
			marketplace: string;
		}> = [];
		for (const mkt of marketplaces) {
			const plugins = await mgr.listAvailablePlugins(mkt.name);
			for (const plugin of plugins) {
				allPlugins.push({ plugin, marketplace: mkt.name });
			}
		}

		this.#showInEditorArea(done =>
			PluginSelector({
				marketplaceCount: marketplaces.length,
				plugins: allPlugins,
				installedIds,
				callbacks: {
					onSelect: async (name, marketplace) => {
						done();
						try {
							const force = installedIds.has(`${name}@${marketplace}`);
							const install = mgr.installPlugin(name, marketplace, { force });
							this.ctx.showStatus(`Installing ${name} from ${marketplace}…`, { until: install });
							await install;
							this.ctx.showStatus(`Installed ${name} from ${marketplace}`);
						} catch (err) {
							this.ctx.showWarning(`Install failed: ${err}`);
						}
					},
					onCancel: done,
				},
			}),
		);
	}

	/** The rewind selector (Esc Esc), its outline on the latest turn, or on entry `startAt` (a turn's Rewind to here…). */
	async showUserMessageSelector(options?: RewindOpen): Promise<void> {
		const entries = this.ctx.sessionManager.getBranch().filter(isTranscriptEntry);
		if (!hasRewindPoint(entries)) {
			this.ctx.showStatus("No messages to branch from");
			return;
		}
		const sessionManager = this.ctx.sessionManager;
		const forest = sessionManager.getTree();
		// Fork column heads count the branches under their turn: counted on the first head drawn.
		let leavesUnder: Map<string, number> | undefined;
		// Where branches part, indexed once on the first question: the page asks for every turn.
		let branches: BranchIndex | undefined;
		const branchIndex = (): BranchIndex => (branches ??= indexBranches(forest));

		return this.#openHistoryPicker(entries.length >= SLOW_TRANSCRIPT_PICKER_ENTRIES, () => {
			const done = () => {
				overlay?.close();
			};
			// Fullscreen alternate-screen overlay: the replica draws over the live
			// transcript, and the normal screen stays untouched until the rewind
			// itself rewrites it.
			const native = this.ctx.shell.native();
			const overlay = this.#showScreen(
				() =>
					fullscreenMenuView(
						"rewind",
						RewindSelector({
							entries,
							jobResults: jobResults(sessionManager.getEntries()),
							siblingPaths: entryId => siblingBranchPaths(branchIndex(), entryId),
							branchesAt: entryId => forkSiblings(branchIndex(), entryId).length + 1,
							branchCount: entryId =>
								(leavesUnder ??= sessionLeafCounts(forest, sessionManager.getLeafId())).get(entryId) ?? 1,
							...options,
							terminalRows: () => this.ctx.shell.size().rows,
							...(native
								? { replica: (turns, clipped) => this.ctx.createTranscriptReplica(turns, clipped) }
								: {}),
							onSelect: (entryId, part) =>
								void this.#rewindTo(entryId, {
									done,
									reopen: () => void this.showUserMessageSelector({ startAt: entryId }),
									part,
								}),
							onCancel: done,
						}),
						undefined,
						REWIND_PAGE,
					),
				{ focus: layerDock },
			);
		});
	}

	/**
	 * Esc on a turn with no assistant output yet (see `InteractiveMode.restoreUnstartedTurn`):
	 * take its prompt back the way Edit does on an aborted turn. Moving the leaf past the prompt
	 * withdraws it from the branch and hands its draft to the editor; the abort that settles the
	 * run is `#rewindTo`'s own, and it waited for idle before the move.
	 */
	async restoreUnstartedTurn(): Promise<void> {
		const prompt = this.ctx.sessionManager
			.getBranch()
			.findLast(entry => isTranscriptEntry(entry) && isUserRequestEntry(entry));
		if (prompt) {
			await this.#rewindTo(prompt.id, { turn: "edit", silent: true, mergeDraft: true });
			return;
		}
		// No user request on the branch (a continue shortcut): still stop the unstarted turn.
		await this.ctx.session.abortForRewind();
		await this.#rebuildEditedTranscript();
	}

	/**
	 * Rewind in place to `target` ({@link AgentSession.navigateTree}): the one move behind Esc Esc
	 * (`/branch`, `/rewind`), `/tree`, and a turn's Edit and Retry, whose pickers differ only in how
	 * they draw the history. The path the leaf leaves stays in the session file as a branch. Work still
	 * running stops first. A user-request target rewinds past itself and its draft replaces the editor
	 * text; any other target is kept. A past `ask` answer reopens its form and is answered again as a
	 * sibling branch. With `branchSummary.enabled`, a picker pick asks whether to summarize the path it
	 * leaves (`summarize` pre-answers yes, as Shift+Enter in `/tree`); Escape there, or aborting the
	 * summary, shows the picker again through `reopen`. `done` closes the picker once the transcript is
	 * rebuilt (so a fullscreen picker never flashes a stale transcript), or before a prompt or summary
	 * run needs the screen. Retry submits the prompt. `part`: an assistant message target is kept only
	 * up to and including that content part, on a new branch holding the cut copy and the results of the
	 * calls it keeps.
	 */
	async #rewindTo(
		target: string | SubmittedUserInput,
		options: {
			done?: () => void;
			reopen?: () => void;
			summarize?: boolean;
			turn?: "edit" | "retry";
			part?: number;
			/** No unsaved-preset warning: the move is the feedback (an Esc restore). */
			silent?: boolean;
			/** Keep what the user typed since Enter behind the restored prompt instead of replacing it. */
			mergeDraft?: boolean;
		},
	): Promise<void> {
		const { reopen, turn } = options;
		let open = true;
		const done = (): void => {
			if (!open) return;
			open = false;
			options.done?.();
		};
		const composer = this.ctx.composer;
		const draft = {
			richText: composer.richText(),
			images: composer.pendingImages.slice(),
			links: composer.pendingImageLinks.slice(),
		};
		let summarizing = false;
		let removeEscape: (() => void) | undefined;
		try {
			if (turn || this.ctx.session.isBusyForSnapshot) {
				if (this.ctx.loopModeEnabled) this.ctx.pauseLoop();
				this.ctx.cancelGoalContinuation();
				this.ctx.cancelPendingSubmission();
				this.ctx.yieldCompaction = undefined;
				this.ctx.compactionQueueOrigin = undefined;
				this.ctx.compactionQueuedMessages = [];
				this.ctx.updatePendingMessagesDisplay();
				await this.ctx.session.abortForRewind();
			}
			// Before the first token the bubble exists, but the session may only record
			// its user entry as the abort unwinds. Never substitute another turn by text.
			const entry =
				typeof target === "string"
					? this.ctx.sessionManager.getEntry(target)
					: this.ctx.sessionManager
							.getBranch()
							.findLast(
								e =>
									e.type === "message" &&
									e.message.role === "user" &&
									e.message.timestamp === target.submittedAt,
							);
			if (!entry) {
				if (typeof target !== "string") {
					// Cancelled before dispatch: there is no persisted turn to rewind past.
					await this.#rebuildEditedTranscript();
					if (target.richText) composer.setRichText(target.richText, target.images ?? [], target.imageLinks);
					else composer.setDraft(target.text, target.images);
					if (turn === "retry") this.ctx.composer.submit();
				}
				done();
				return;
			}
			const entryId = entry.id;
			const isUserTarget = isTranscriptEntry(entry) && isUserRequestEntry(entry);
			const isAskResult =
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "ask";
			const realLeafId = this.ctx.sessionManager.getLeafId();
			if (entryId === realLeafId && !isUserTarget && !isAskResult && options.part === undefined) {
				done();
				this.ctx.showStatus("Already at this point");
				return;
			}

			let summarize = options.summarize === true;
			let customInstructions: string | undefined;
			if (!turn && !summarize && cfgBranchSummaryEnabled.get(settings)) {
				done();
				while (true) {
					const choice = await this.ctx.showHookSelector(
						"Summarize branch?",
						["No summary", "Summarize", "Summarize with custom prompt"],
						undefined,
						{ kind: "user" },
					);
					if (choice === undefined) {
						reopen?.();
						return;
					}
					summarize = choice !== "No summary";
					if (choice !== "Summarize with custom prompt") break;
					customInstructions = await this.ctx.showHookEditor(
						"Custom summarization instructions",
						undefined,
						undefined,
						{ kind: "user" },
					);
					// Cancelling the custom prompt returns to the summary choice.
					if (customInstructions !== undefined) break;
				}
			}

			// A cut copy lands on a new entry: the transcript is drawn again, not truncated in place.
			const treeRewind =
				turn || options.part !== undefined ? undefined : this.#treeRewindBoundary(entryId, realLeafId);
			if (summarize) {
				// The summary runs under the composer, where the interrupt key aborts it.
				done();
				summarizing = true;
				removeEscape = composer.addKeyHandler(key => {
					if (!this.ctx.keybindings.matches(key, "app.interrupt")) return false;
					this.ctx.session.abortBranchSummary();
					return true;
				});
				this.ctx.showWorking("maintenance", {
					label: "Summarizing branch…",
					startedAt: Date.now(),
					interruptKey: this.ctx.maintenanceInterruptKey(),
				});
			}
			let result = await this.ctx.session.navigateTree(entryId, {
				summarize,
				customInstructions,
				allowAskReopen: true,
				requireIdle: true,
				keepPart: options.part,
			});
			// A past `ask` answer is not landed on: its form opens again, and the fresh answer
			// becomes a sibling branch (issue #5642).
			if (result.reopenAsk) {
				done();
				const reanswer = await this.#reanswerAsk(result.reopenAsk.html);
				if (!reanswer) return;
				result = await this.ctx.session.navigateTree(entryId, {
					summarize,
					customInstructions,
					allowAskReopen: true,
					requireIdle: true,
					reanswerAskResult: reanswer,
				});
			}
			if (result.aborted) {
				done();
				reopen?.();
				return;
			}
			if (result.cancelled) {
				done();
				return;
			}
			const fastRewind =
				treeRewind !== undefined &&
				!result.summaryEntry &&
				!result.askReanswerCommitted &&
				this.ctx.sessionManager.getLeafId() === treeRewind.expectedLeafId &&
				this.ctx.truncateTranscriptFromMessage(treeRewind.message);
			if (turn) {
				await this.#rebuildEditedTranscript();
			} else {
				if (!fastRewind) await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
				await this.ctx.reloadTodos();
			}
			this.ctx.statusLine.refresh();
			if (isUserTarget) {
				const restoredRich =
					result.editorRichText ??
					(result.editorText !== undefined ? legacyTextToRichText(result.editorText) : undefined);
				const restoredImages = result.editorImages ?? [];
				const later =
					options.mergeDraft && (draft.richText.length > 0 || draft.images.length > 0) ? draft : undefined;
				if (later && restoredRich) {
					// The prompt the turn took, then whatever was typed or attached since Enter.
					composer.setRichText(
						later.richText.length > 0
							? [restoredRich, "\n", shiftImageAtoms(later.richText, restoredImages.length)]
							: restoredRich,
						[...restoredImages, ...later.images],
						[...restoredImages.map(() => undefined), ...later.links],
					);
				} else if (restoredRich) composer.setRichText(restoredRich, restoredImages);
				else composer.setDraft(result.editorText ?? "", result.editorImages);
				if (turn === "retry") composer.submit();
			}
			done();
			if (result.askReanswerCommitted) {
				// Unlike a live `ask`, a re-answer leaves the agent idle: resume it only now, after the
				// rebuild, so the resumed turn never renders against the stale transcript (issue #6483).
				this.ctx.session.resumeAfterAskReanswer();
				return;
			}
			if (turn !== "retry" && !options.silent) this.#warnUnsavedModelPreset();
		} catch (error) {
			done();
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		} finally {
			if (summarizing) this.ctx.clearWorking("maintenance");
			removeEscape?.();
		}
	}

	async #rebuildEditedTranscript(): Promise<void> {
		this.ctx.eventController.resetTranscriptAnchors();
		this.ctx.clearTransientSessionUi();
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
	}

	/**
	 * A transcript turn's hold-menu action on `message`, found on the current branch by role and timestamp:
	 * `rewind` opens the rewind selector on it; `edit` rewinds past the turn's prompt and puts it in the editor,
	 * as Esc Esc does; `retry` rewinds the same way and sends the prompt again ({@link #rewindTo}); `fork` moves
	 * onto a new session holding the conversation up to the message, the old one kept on disk.
	 */
	async runTurnAction(turn: TurnAct, message: TurnMessage, pending?: SubmittedUserInput): Promise<void> {
		if (turn === "retry" && (this.ctx.composer.text().trim() || this.ctx.composer.pendingImages.length > 0)) {
			this.ctx.showStatus("Send or clear the draft to retry this turn", feedback.hint);
			return;
		}
		const branch = this.ctx.sessionManager.getBranch();
		const index = branch.findLastIndex(
			e => e.type === "message" && e.message.role === message.role && e.message.timestamp === message.at,
		);
		const entry = branch[index];
		if (!entry) {
			if (message.role === "user" && pending?.submittedAt === message.at && (turn === "edit" || turn === "retry")) {
				await this.#rewindTo(pending, { turn });
				return;
			}
			this.ctx.showStatus("That message is no longer on this branch");
			return;
		}
		if (turn === "rewind") {
			await this.showUserMessageSelector({ startAt: entry.id });
			return;
		}
		if (turn === "fork") {
			await this.#forkAt(entry.id);
			return;
		}
		// The turn's prompt: the message itself, or the last one asked before the answer.
		const prompt = message.role === "user" ? entry : branch.slice(0, index).findLast(e => isUserRequestEntry(e));
		if (!prompt) {
			this.ctx.showStatus("No prompt to resend before this answer");
			return;
		}
		await this.#rewindTo(prompt.id, { turn });
	}

	/** Fork from here: the session moves onto a new file holding the conversation up to `entryId`. */
	async #forkAt(entryId: string): Promise<void> {
		// An entry fork requires an idle session; stop the running turn first.
		if (this.ctx.session.isStreaming) await this.ctx.session.abort();
		const previous = this.ctx.sessionManager.isSessionOnDisk() ? this.ctx.sessionManager.getSessionId() : undefined;
		// The fork keeps a prefix of the history on screen: drop only what it leaves out, as a rewind does.
		const shown = this.ctx.transcriptMessages();
		try {
			if (!(await this.ctx.session.fork(entryId))) {
				this.ctx.showError("Fork failed (session not persisted or cancelled)");
				return;
			}
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return;
		}
		if (!this.ctx.keepTranscriptPrefix(shown)) await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		this.ctx.statusLine.refresh();
		this.ctx.showStatus(
			previous ? `Forked into a new session · /resume ${previous} returns` : "Forked into a new session",
		);
		this.#warnUnsavedModelPreset();
	}

	/** After a resume, fork or rewind: warn when the session is on unsaved role edits to its preset. */
	#warnUnsavedModelPreset(): void {
		const warning = unsavedModelPresetWarning(this.ctx.settings);
		if (warning) this.ctx.showWarning(warning);
	}

	async showCopySelector(): Promise<void> {
		// The session on screen: a focused subagent's transcript, else the main one.
		const session = this.ctx.viewSession;
		const entries = session.sessionManager.getBranch().filter(isTranscriptEntry);
		if (entries.length === 0) {
			this.ctx.showStatus("Nothing to copy yet.");
			return;
		}

		return this.#openHistoryPicker(entries.length >= SLOW_TRANSCRIPT_PICKER_ENTRIES, () => {
			const done = () => overlay?.close();
			const overlay = this.#showScreen(
				() =>
					fullscreenMenuView(
						"copy",
						CopySelector({
							entries,
							jobResults: jobResults(session.sessionManager.getEntries()),
							onPick: (content, label) => {
								done();
								if (!content.trim()) {
									this.ctx.showStatus("Nothing to copy in that item");
									return;
								}
								void copyToClipboard(content).then(
									() => this.ctx.showStatus(`Copied ${label} to clipboard`, feedback.receipt),
									(error: unknown) => this.ctx.showWarning(errorMessage(error)),
								);
							},
							onOpen: (href, label) => {
								done();
								openPath(href);
								this.ctx.showStatus(`Opening ${label}: ${href}`);
							},
							onCancel: done,
							terminalRows: () => this.ctx.shell.size().rows,
						}),
					),
				{ focus: layerContent },
			);
		});
	}

	async showTreeSelector(): Promise<void> {
		const tree = this.ctx.sessionManager.getTree();
		const realLeafId = this.ctx.sessionManager.getLeafId();

		if (tree.length === 0) {
			this.ctx.showStatus("No entries in session");
			return;
		}

		return this.#openHistoryPicker(treeSize(tree) >= SLOW_TREE_PICKER_ENTRIES, () =>
			this.#mountTreeSelector(tree, realLeafId),
		);
	}

	#mountTreeSelector(tree: readonly SessionTreeNode[], realLeafId: string | null): void {
		this.#showInEditorArea(done =>
			TreeSelector({
				roots: tree,
				currentLeafId: realLeafId,
				terminalHeight: untrack(this.ctx.shell.size).rows,
				onSelect: (entryId, options) =>
					this.#rewindTo(entryId, {
						done,
						reopen: () => void this.showTreeSelector(),
						summarize: options.summarize,
					}),
				onCancel: done,
				onLabelChange: (entryId, label) => this.ctx.sessionManager.appendLabelChange(entryId, label),
				initialFilterMode: cfgTreeFilterMode.get(settings),
				sessionName: this.ctx.sessionManager.getSessionName(),
			}),
		);
	}

	/**
	 * First rendered message a pure tree rewind drops, plus the leaf id the
	 * navigation is expected to land on. `targetId` must sit on the current
	 * leaf's path; a user-request target rewinds PAST itself (navigateTree
	 * moves the leaf to its parent and hands the draft back to the editor),
	 * every other target keeps the target as the new leaf. Returns undefined
	 * when the navigation is not a pure rewind or the boundary entry cannot
	 * anchor an in-place truncation (non-message boundary; custom messages
	 * render unkeyed components, so a skill/collab target takes the replay).
	 */
	#treeRewindBoundary(
		targetId: string,
		leafId: string | null,
	): { message: AgentMessage; expectedLeafId: string } | undefined {
		if (!leafId) return undefined;
		const target = this.ctx.sessionManager.getEntry(targetId);
		if (!target) return undefined;
		const rewindsPastTarget = isUserRequestEntry(target);
		if (!rewindsPastTarget && target.type === "custom_message") return undefined;
		// Walk leaf → root: proves the target is on the current path and finds
		// the first entry the rewind drops.
		let firstDropped: SessionEntry | undefined;
		let cursor = this.ctx.sessionManager.getEntry(leafId);
		while (cursor && cursor.id !== targetId) {
			firstDropped = cursor;
			cursor = cursor.parentId ? this.ctx.sessionManager.getEntry(cursor.parentId) : undefined;
		}
		if (!cursor) return undefined;
		const boundary = rewindsPastTarget ? target : firstDropped;
		if (boundary?.type !== "message") return undefined;
		// A root rewind (expected leaf null) empties the transcript but may leave
		// components rendered before the first message stale — take the
		// destructive replay instead.
		// A prompt with earlier preludes lands farther back. Let the leaf check select a full
		// replay in that case: a rendered row before the prompt may have been removed too.
		const expectedLeafId = rewindsPastTarget ? target.parentId : targetId;
		if (expectedLeafId === null) return undefined;
		return {
			message: boundary.message,
			expectedLeafId,
		};
	}

	/**
	 * Re-open the `ask` form with the original `html` (issue #5642):
	 * runs a standalone `AskTool.execute()` outside a normal agent turn,
	 * reusing the same dialog primitives a live `ask` tool call gets.
	 * Returns `undefined` when the user cancels — mirrors `navigateTree`'s
	 * cancellation contract instead of throwing.
	 */
	async #reanswerAsk(html: string): Promise<AgentToolResult<AskToolDetails> | undefined> {
		const uiContext = this.ctx.getToolUIContext();
		if (!uiContext) {
			this.ctx.showError("Ask tool UI is not ready");
			return undefined;
		}
		const toolSession: ToolSession = {
			cwd: this.ctx.sessionManager.getCwd(),
			hasUI: true,
			settings: this.ctx.settings,
			getSessionFile: () => this.ctx.sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => null,
			getPlanModeState: () => this.ctx.session.getPlanModeState(),
		};
		const askTool = new AskTool(toolSession);
		const context = this.ctx.session.buildAskReanswerContext(uiContext);
		try {
			return await askTool.execute("tree-reanswer", { html }, undefined, undefined, context);
		} catch (error) {
			if (error instanceof ToolAbortError) return undefined;
			throw error;
		}
	}

	async showSessionSelector(source?: ForeignSessionSource): Promise<void> {
		let sessions: SessionInfo[];
		let onSelectSession: (session: SessionInfo) => Promise<boolean>;
		let selectorOptions: Omit<SessionSelectorProps, "sessions" | "onSelect" | "onCancel" | "onExit">;

		if (source) {
			const sourceName = foreignSessionSourceName(source);
			const store = createForeignSessionStore(source);
			let foreignSessions: ForeignSessionInfo[];
			try {
				foreignSessions = await store.list();
			} catch (error) {
				this.ctx.showError(
					`Failed to list ${sourceName} sessions: ${error instanceof Error ? error.message : String(error)}`,
				);
				return;
			}
			if (foreignSessions.length === 0) {
				this.ctx.showWarning(`No ${sourceName} sessions found`);
				return;
			}
			const foreignByPath = new Map(foreignSessions.map(session => [session.path, session]));
			// As `/resume`: this folder's sessions, Tab for every project's.
			const { folder, all } = foreignSessionListings(foreignSessions, this.ctx.sessionManager.getCwd());
			sessions = folder;
			onSelectSession = async session => {
				try {
					await this.ctx.settings.flush();
				} catch (error) {
					this.ctx.showError(
						`Failed to save pending settings: ${error instanceof Error ? error.message : String(error)}`,
					);
					return false;
				}
				const foreignSession = foreignByPath.get(session.path);
				if (!foreignSession) throw new Error(`Selected ${sourceName} session is no longer available`);
				const imported = await persistForeignSession(store, foreignSession, {
					fallbackCwd: this.ctx.sessionManager.getCwd(),
					suppressBreadcrumb: true,
				});
				const sessionFile = imported.getSessionFile();
				if (!sessionFile) throw new Error(`Failed to persist ${sourceName} session`);
				await imported.close();
				return await this.handleResumeSession(sessionFile, { settingsFlushed: true });
			};
			selectorOptions = {
				title: `Import ${sourceName} Session`,
				projectName: path.basename(getProjectDir()),
				loadAllSessions: async () => ({ sessions: all }),
			};
		} else {
			const [listing, pinnedIds] = await Promise.all([
				SessionManager.listForPicker(
					this.ctx.sessionManager.getCwd(),
					this.ctx.sessionManager.getSessionDir(),
					undefined,
					cfgSessionWorktreeScope.get(this.ctx.settings),
					this.ctx.settings,
				),
				loadPinnedSessionIds(),
			]);
			sessions = listing.sessions;
			const historyStorage = this.ctx.historyStorage;
			const historyMatcher = historyStorage
				? (query: string, sessionIds?: ReadonlySet<string>) =>
						historyStorage.matchingSessionExcerpts(query, 200, sessionIds)
				: undefined;
			onSelectSession = session => this.handleResumeSession(session.path, { followContinuation: true });
			selectorOptions = {
				onDelete: async session => {
					if (!(await this.#detachActiveSessionBeforeDeletion(session.path))) {
						return false;
					}
					try {
						await this.#deleteSessionWithArtifacts(session.path);
						return true;
					} catch (error) {
						throw new Error(
							`Failed to delete session: ${error instanceof Error ? error.message : String(error)}`,
							{ cause: error },
						);
					}
				},
				onRename: async (session, title): Promise<string | undefined> => {
					if (this.ctx.sessionManager.getSessionFile() === session.path) {
						// A session that has only been read does not hold
						// its ownership lease, so another omp process can
						// claim it; the live rename would then fork onto
						// a sibling and still report success, leaving the
						// row here pointing at the old path. Claim the
						// lease up front and refuse while it is held by
						// someone else.
						const claim = new FileSessionStorage().claimSession(session.id, session.path);
						if (!claim) {
							throw new Error("Failed to rename session: it is currently in use by another omp process");
						}
						try {
							const renamed = await this.ctx.sessionManager.setSessionName(title, "user");
							return renamed ? this.ctx.sessionManager.getSessionName() : undefined;
						} finally {
							claim();
						}
					}
					const renamed = await SessionManager.renameSessionTitle(session.path, title, {
						cwd: session.cwd,
					});
					// The picker renders the failure itself; throwing
					// hands it the reason so it can show one message
					// instead of two.
					if (!renamed) {
						throw new Error("Failed to rename session: it is currently in use or no longer available");
					}
					return renamed;
				},
				onSetPinned: async (session, pinned) => {
					await setSessionPinned(session.id, pinned);
					this.ctx.applySessionPin(session.id, pinned);
				},
				historyMatcher,
				projectName: path.basename(getProjectDir()),
				completeSessions: listing.complete,
				loadAllSessions: () => SessionManager.listAllForPicker(),
				loadFamilyTree: paths => readFamilyTree(paths),
				pinnedIds,
				// Tolerant of partial contexts and in-memory sessions (undefined file means no marker).
				currentSessionPath: this.ctx.sessionManager.getSessionFile?.() ?? undefined,
			};
		}

		// Keep the fullscreen picker on the alternate buffer while a selected
		// session is loaded and its transcript is rebuilt.
		const done = () => overlay?.close();
		const locked = signal(false);
		const overlay = this.#showScreen(
			() =>
				fullscreenMenuView(
					"sessions",
					SessionSelector({
						...selectorOptions,
						sessions,
						locked,
						terminalRows: () => this.ctx.shell.size().rows,
						showOverlay: (view, options) => this.ctx.shell.overlays.show(view, options),
						fillHeight: true,
						windowed: () => this.ctx.shell.native() && this.ctx.shell.host?.feature("window") === true,
						onSelect: session => {
							if (locked.peek()) return;
							locked.set(true);
							void (async () => {
								let keepOpen = false;
								try {
									keepOpen = !(await onSelectSession(session as SessionInfo));
								} catch (error) {
									this.ctx.showError(error instanceof Error ? error.message : String(error));
								} finally {
									if (keepOpen) locked.set(false);
									else done();
								}
							})();
						},
						onCancel: done,
						onExit: () => {
							// Release the alt buffer before teardown: shutdown() awaits flush/save/
							// dispose/drain before the shell stops.
							done();
							void this.ctx.shutdown();
						},
					}),
				),
			{ focus: sessionSelectorFocus },
		);
	}

	#refreshSessionTerminalTitle(): void {
		const sessionManager = this.ctx.sessionManager as {
			getSessionName?: () => string | undefined;
			getCwd: () => string;
			titleSource?: "auto" | "user" | undefined;
		};
		setSessionTerminalTitle(sessionManager.getSessionName?.(), sessionManager.getCwd());
	}

	/**
	 * Delete the session file `sessionPath`, its rows in history.db and
	 * stats.db, and its artifacts dir. The current session manager's recap journal
	 * ({@link SessionManager.getRecapJournalPath}), set for a session rooted in
	 * an agent dir of its own, is where this root's sessions keep their
	 * recaps, so their rows are purged there too.
	 */
	async #deleteSessionWithArtifacts(sessionPath: string): Promise<void> {
		await new FileSessionStorage().deleteSessionWithArtifacts(sessionPath, {
			recapJournalPath: this.ctx.sessionManager.getRecapJournalPath(),
		});
	}

	async #detachActiveSessionBeforeDeletion(sessionPath: string): Promise<boolean> {
		const currentSessionFile = this.ctx.sessionManager.getSessionFile();
		if (currentSessionFile !== sessionPath) {
			return true;
		}

		await this.ctx.prepareSessionSwitch();
		const detached = await this.ctx.session.newSession();
		if (!detached) {
			return false;
		}
		await this.ctx.unfocusSession();
		this.ctx.eventController.resetTranscriptAnchors();
		this.ctx.resetObserverRegistry();
		this.#refreshSessionTerminalTitle();

		this.ctx.clearTransientSessionUi({ sessionReplaced: true });
		this.ctx.statusLine.refresh();
		this.ctx.statusLine.resetActiveTime();
		this.ctx.updateEditorBorderColor();
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		return true;
	}

	async handleResumeSession(
		sessionPath: string,
		options?: ResumeSessionOptions & { settingsFlushed?: boolean },
	): Promise<boolean> {
		const previousCwd = this.ctx.sessionManager.getCwd();
		// Flush pending settings writes before switching sessions so a save
		// failure leaves the session, process project dir, and Settings in the
		// source scope.
		if (!options?.settingsFlushed) {
			try {
				await this.ctx.settings.flush();
			} catch (err) {
				this.ctx.showError(`Failed to save pending settings: ${err instanceof Error ? err.message : String(err)}`);
				return false;
			}
		}
		// The conversation may have gone on in a sibling file while another process held this one.
		const continuation =
			options?.continuation ??
			(options?.followContinuation ? await findSessionContinuation(sessionPath) : undefined);
		const target = await this.#relocateStranded(continuation?.session.path ?? sessionPath);
		await this.ctx.prepareSessionSwitch();
		// AgentSession owns the transaction. It restores the complete source state
		// if applying the target project's cwd fails, including in-memory sessions.
		let modelFallbackWarning: string | undefined;
		// The warning of the last cwd application, which names where the session ends up. Shown after the
		// re-render below, which would clear it; a switch that does not commit renders nothing more, so a
		// rollback's warning shows at once.
		let memoryWarning: string | undefined;
		let switched = false;
		try {
			switched = await this.ctx.session.switchSession(target.sessionPath, {
				onCwdChange: async (newCwd, sourceCwd) => {
					memoryWarning = undefined;
					if (normalizePathForComparison(newCwd) === normalizePathForComparison(sourceCwd)) return true;
					return this.ctx.applyCwdChange(newCwd, {
						// The switch calls back with the directory this resume started in only to roll back to it.
						restore: normalizePathForComparison(newCwd) === normalizePathForComparison(previousCwd),
						onWarning: warning => {
							memoryWarning = warning;
						},
					});
				},
				onModelFallback: warning => {
					modelFallbackWarning = warning;
				},
			});
		} finally {
			if (!switched && memoryWarning) this.ctx.showWarning(memoryWarning);
		}
		if (!switched) return false;
		await this.ctx.unfocusSession();
		this.ctx.eventController.resetTranscriptAnchors();
		// Only now does the session manager name the resumed file: the reset points the main
		// session at it and rebuilds the subagent tray from it. A failed switch keeps both.
		this.ctx.resetObserverRegistry();
		this.ctx.clearTransientSessionUi({ sessionReplaced: true });
		const newCwd = this.ctx.sessionManager.getCwd();
		const movedProject = normalizePathForComparison(newCwd) !== normalizePathForComparison(previousCwd);
		const recordedCwd = this.ctx.sessionManager.getRecordedCwd();
		const directoryUnavailable =
			recordedCwd !== undefined && normalizePathForComparison(recordedCwd) !== normalizePathForComparison(newCwd);
		this.#refreshSessionTerminalTitle();
		this.ctx.updateEditorBorderColor();

		// Clear and re-render the chat
		await this.ctx.renderInitialMessages({ clearTerminalHistory: true });
		await this.ctx.reloadTodos();
		if (target.movedFrom)
			this.ctx.showStatus(
				`Resumed session, moved here from missing ${shortenPath(target.movedFrom)}`,
				feedback.hint,
			);
		else if (movedProject) this.ctx.showStatus(`Resumed session in ${shortenPath(newCwd)}`, feedback.hint);
		if (directoryUnavailable) {
			this.ctx.showWarning(
				`Session directory ${shortenPath(recordedCwd)} is missing or cannot be entered; continuing in ${shortenPath(newCwd)}`,
			);
		}
		if (continuation) this.ctx.showWarning(formatSessionContinuationNotice(continuation));
		if (modelFallbackWarning) this.ctx.showWarning(modelFallbackWarning);
		if (memoryWarning) this.ctx.showWarning(memoryWarning);
		this.#warnUnsavedModelPreset();
		return true;
	}

	/**
	 * Move a session stranded under the current folder (see
	 * {@link SessionManager.isStrandedIn}) into it before resuming: its recorded
	 * directory is gone and cannot be entered.
	 * Returns the session file to switch to.
	 * @throws when the move fails, e.g. another omp process writes the session.
	 */
	async #relocateStranded(sessionPath: string): Promise<{ sessionPath: string; movedFrom?: string }> {
		const sessionManager = this.ctx.sessionManager;
		// Never move the live session out from under its own writer.
		if (sessionManager.getSessionFile() === sessionPath) return { sessionPath };
		const cwd = sessionManager.getCwd();
		const sessionDir = sessionManager.getSessionDir();
		const info = await readSessionInfo(sessionPath);
		if (!info || !(await SessionManager.isStrandedIn(info, cwd, sessionDir, this.ctx.settings)))
			return { sessionPath };
		try {
			const relocated = await SessionManager.openRelocated(sessionPath, info.cwd, cwd, sessionDir);
			const movedPath = relocated.getSessionFile() ?? sessionPath;
			await relocated.close();
			return { sessionPath: movedPath, movedFrom: info.cwd };
		} catch (error) {
			throw new Error(
				`Could not move the session here from missing ${shortenPath(info.cwd)}: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
	}

	async handleSessionDeleteCommand(): Promise<void> {
		const sessionFile = this.ctx.sessionManager.getSessionFile();
		if (!sessionFile) {
			this.ctx.showError("No session file to delete (in-memory session)");
			return;
		}

		// Check if session file exists (may not exist for brand new sessions)
		const storage = new FileSessionStorage();
		const fileExists = await storage.exists(sessionFile);
		if (!fileExists) {
			this.ctx.showError("Session has not been saved yet");
			return;
		}

		const confirmed = await this.ctx.showHookConfirm(
			"Delete Session",
			"This will permanently delete the current session.\nYou will be returned to the session selector.",
			undefined,
			{ kind: "user" },
		);

		if (!confirmed) return;

		if (!(await this.#detachActiveSessionBeforeDeletion(sessionFile))) {
			this.ctx.showStatus("Delete cancelled", feedback.state);
			return;
		}

		// Delete the session file and artifacts directory
		await this.#deleteSessionWithArtifacts(sessionFile);

		// Show session selector
		this.ctx.showStatus("Session deleted");
		await this.showSessionSelector();
	}

	/**
	 * Run the OAuth login flow for `providerId` inside a cancellable login
	 * dialog in the composer's place. Esc aborts: the dialog's abort signal
	 * reaches the provider flow, any pending prompt rejects, and the composer
	 * comes back at once. Returns true when credentials were stored.
	 */
	async #handleOAuthLogin(providerId: string): Promise<boolean> {
		const { getOAuthCredentialProvider, getOAuthProviders, PASTE_CODE_LOGIN_PROVIDERS } = await loadProviderAuthUi();
		const provider = getOAuthProviders().find(candidate => candidate.id === providerId);
		this.ctx.showStatus(provider ? `Starting sign-in: ${provider.name}…` : "Starting sign-in…");
		const useManualInput = PASTE_CODE_LOGIN_PROVIDERS.has(providerId);
		const restoreEditor = () => handle.close();
		const dialog = new LoginDialogState(
			providerId,
			(_success, message) => {
				// Fires on Esc: unblock the composer at once; the aborted flow's
				// rejection settles the awaited login below.
				restoreEditor();
				if (message) this.ctx.showStatus(message);
			},
			openPath,
		);
		const handle = this.ctx.showEditorAreaDialog(() => LoginDialog({ state: dialog }));
		try {
			const identity = await this.ctx.session.modelRegistry.authStorage.oauth.login(providerId, {
				signal: dialog.signal,
				onBrowserSession: captureBrowserSession,
				onAuth: (info: { url: string; launchUrl?: string; instructions?: string }) => {
					// The dialog shows the full URL (SSH-safe copy target) and
					// opens the browser best-effort.
					dialog.showAuth(info.url, info.instructions, info.launchUrl);
				},
				onPrompt: prompt => dialog.showPrompt(prompt),
				onProgress: (message: string) => {
					dialog.showProgress(message);
				},
				// Paste-code providers (e.g. Codex) may need the user to paste the
				// fallback redirect URL when the loopback callback can't complete
				// (headless/remote/Windows). The dialog's focused field takes the
				// paste the OAuth flow consumes — the hidden composer's `/login <url>`
				// path is unreachable while the dialog holds focus (#5339).
				onManualCodeInput: useManualInput
					? signal =>
							dialog.showManualInput(
								`If sign-in didn’t finish, paste the address from your browser (or the code it shows), then press ${formatKeyHint("enter")}:`,
								signal,
							)
					: undefined,
			});
			// Re-discover the just-authenticated provider and adopt a default model
			// when the session had none, so the status line stops reading "no-model".
			await this.ctx.session.refreshAfterLogin(providerId);
			this.ctx.statusLine.refresh();
			this.ctx.updateEditorBorderColor();
			// Name the account (and Anthropic organization) that was stored so a
			// login that lands on an unintended account/subscription is visible
			// immediately instead of silently replacing an existing registration.
			const who = formatLoginIdentity(identity);
			const destination = await credentialStoreLabel(getOAuthCredentialProvider(providerId));
			this.ctx.present(() =>
				outcomeLinesView([
					[
						"success",
						successText(`Successfully logged in to ${providerDisplayName(providerId)}${who ? ` as ${who}` : ""}`),
					],
					...(identity
						? loginFollowUps(providerId, identity, `/login ${providerId}`).map(
								({ tone, text }) => [tone, text] as const,
							)
						: []),
					["dim", `Credentials saved to ${destination}`],
				]),
			);
			return true;
		} catch (error: unknown) {
			if (dialog.signal.aborted) {
				// User-cancelled: the dialog already restored the composer and
				// surfaced "Login cancelled".
				return false;
			}
			if (error instanceof LoginCancelledError) {
				// Declining the provider's consent screen is a choice, not a failure.
				this.ctx.showStatus(error.message);
				return false;
			}
			this.ctx.showError(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
			return false;
		} finally {
			restoreEditor();
		}
	}

	async #handleCredentialLogout(
		providerId: string,
		account: LogoutAccount,
		action: LogoutAccountAction,
	): Promise<void> {
		const providerName = providerDisplayName(providerId);
		try {
			// Before the logout: removing a broker-unserved provider's last local login hands it back to the broker.
			const source = await credentialStoreLabel(providerId);
			const { removed, remainingSource, signOutError } = await logoutCredential(
				this.ctx.session,
				providerId,
				account.credentialId,
				action,
			);
			if (!removed) {
				this.ctx.showError(`Logout skipped: ${account.label} is no longer stored for ${providerName}.`);
				return;
			}

			const signedOut = account.connection
				? action === "sign-out-local" || signOutError !== undefined
					? `Signed out ${account.label} on this device`
					: `Disconnected ${account.label} from ${providerName}`
				: `Successfully logged out ${account.label} from ${providerName}`;
			const lines: [string, string][] = [
				["success", successText(signedOut)],
				["dim", `Credential removed from ${source}`],
			];
			if (signOutError !== undefined) {
				const manage = account.connection?.manage;
				lines.push([
					"warning",
					manage ? `Could not disconnect the account. Finish at ${manage.label}: ${manage.url}` : signOutError,
				]);
			}
			if (remainingSource) {
				lines.push([
					"warning",
					account.connection
						? `${providerName} is still available through another sign-in or key.`
						: `${providerName} is still authenticated via ${remainingSource}`,
				]);
			}
			this.ctx.present(() => outcomeLinesView(lines));
		} catch (error: unknown) {
			this.ctx.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async #showOAuthLogoutAccountSelector(providerId: string): Promise<void> {
		const authStorage = this.ctx.session.modelRegistry.authStorage;
		let accounts: LogoutAccount[];
		try {
			accounts = await listLogoutAccounts(authStorage, providerId, this.ctx.session.sessionId);
		} catch (error: unknown) {
			this.ctx.showError(
				`Could not load stored credentials: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		const { getOAuthProviders } = await loadProviderAuthUi();
		const provider = getOAuthProviders().find(candidate => candidate.id === providerId);
		const providerName = providerDisplayName(providerId);
		if (accounts.length === 0) {
			const source = authStorage.keys.describe(
				provider?.storeCredentialsAs ?? providerId,
				this.ctx.session.sessionId,
			);
			const suffix = source ? ` Current auth comes from ${source}; remove that source to log out.` : "";
			this.ctx.showError(`Logout skipped: no stored credentials for ${providerName}.${suffix}`);
			return;
		}

		this.#showInEditorArea(done =>
			LogoutAccountSelector({
				provider: providerName,
				accounts,
				onSelect: (account, action) => {
					done();
					void this.#handleCredentialLogout(providerId, account, action);
				},
				onOpenConnection: openPath,
				onCancel: done,
			}),
		);
	}

	async showOAuthSelector(mode: "login" | "logout", providerId?: string): Promise<void> {
		if (providerId) {
			if (mode === "login") {
				await this.#handleOAuthLogin(providerId);
			} else {
				await this.#showOAuthLogoutAccountSelector(providerId);
			}
			return;
		}

		const { getOAuthProviders } = await loadProviderAuthUi();
		if (mode === "logout") {
			await this.#refreshOAuthProviderAuthState();
			const oauthProviders = getOAuthProviders();
			const loggedInProviders = oauthProviders.filter(provider =>
				this.ctx.session.modelRegistry.authStorage.credentials.has(provider.id),
			);
			if (loggedInProviders.length === 0) {
				this.ctx.showStatus("No stored provider credentials to log out. Remove env or config auth at its source.");
				return;
			}
		}

		// Each credential the picker can act on is checked once while it is open; a closed picker drops late answers.
		const authState = signal<ReadonlyMap<string, OAuthAuthState>>(new Map());
		let open = true;
		const authSession = this.ctx.session;
		const authStorage = authSession.modelRegistry.authStorage;
		for (const provider of getOAuthProviders()) {
			const stored =
				mode === "logout"
					? authStorage.credentials.has(provider.id)
					: authStorage.keys.source(provider.id) !== undefined;
			if (!stored) continue;
			authState.set(new Map([...authState.peek(), [provider.id, "checking"]]));
			void authSession.modelRegistry
				.getApiKeyForProvider(provider.id, authSession.sessionId)
				.then(
					apiKey => !!apiKey,
					() => false,
				)
				.then(valid => {
					if (open) authState.set(new Map([...authState.peek(), [provider.id, valid ? "valid" : "invalid"]]));
				});
		}
		this.#showInEditorArea(done => {
			const close = () => {
				open = false;
				done();
			};
			return OAuthSelector({
				mode,
				auth: this.ctx.session.modelRegistry.authStorage,
				disabledProviders: cfgDisabledProviders.get(settings),
				authState,
				onSelect: selectedProviderId => {
					close();
					if (mode === "login") void this.#handleOAuthLogin(selectedProviderId);
					else void this.#showOAuthLogoutAccountSelector(selectedProviderId);
				},
				onCancel: close,
			});
		});
	}

	async showSessionPinSelector(): Promise<void> {
		const session = this.ctx.session;
		if (session.isStreaming) {
			this.ctx.showStatus("Cannot pin an account while the session is streaming.");
			return;
		}
		let accountList: SessionOAuthAccountList | undefined;
		try {
			const loading = session.listCurrentProviderOAuthAccounts();
			this.ctx.showStatus("Loading provider accounts…", { until: loading });
			accountList = await loading;
		} catch (error) {
			this.ctx.showError(
				`Could not load provider accounts: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		if (!accountList) {
			this.ctx.showStatus("Select a model before pinning a provider account.");
			return;
		}
		const providerName = providerDisplayName(accountList.provider);
		const accounts = toSessionPinAccounts(accountList.accounts);
		if (accounts.length === 0) {
			const source = session.modelRegistry.authStorage.keys.describe(accountList.provider, session.sessionId);
			this.ctx.showStatus(
				source
					? `No stored OAuth accounts for ${providerName}. Current auth comes from ${source}.`
					: `No stored OAuth accounts for ${providerName}. Use /login to add one.`,
			);
			return;
		}

		this.#showInEditorArea(done =>
			SessionAccountSelector({
				provider: providerName,
				accounts,
				onSelect: account => {
					done();
					if (!session.pinCurrentProviderOAuthAccount(account.credentialId)) {
						this.ctx.showWarning(`${account.label} is no longer available to pin.`);
						return;
					}
					this.ctx.showStatus(`Pinned ${account.label} to this session for ${providerName}.`);
					this.ctx.statusLine.refresh();
				},
				onCancel: done,
			}),
		);
	}

	async showResetUsageSelector(): Promise<void> {
		const session = this.ctx.session;
		let statuses: ResetCreditAccountStatus[];
		try {
			const loading = session.listResetCredits();
			this.ctx.showStatus("Checking saved rate-limit resets…", { until: loading });
			statuses = await loading;
		} catch (error) {
			this.ctx.showError(
				sanitizeText(
					`Could not load saved resets: ${error instanceof Error ? error.message : String(error)}`.replace(
						/[\r\n\t]+/g,
						" ",
					),
				),
			);
			return;
		}
		const accounts = toResetUsageAccounts(statuses);
		if (accounts.length === 0) {
			this.ctx.showStatus("No provider accounts found. Use /login to add one.");
			return;
		}
		if (!accounts.some(account => account.availableCount > 0)) {
			this.ctx.showStatus(
				accounts.some(account => account.error)
					? "No saved resets available — some accounts couldn't be reached (try /login)."
					: "No saved rate-limit resets available to spend right now.",
			);
			return;
		}
		this.#showInEditorArea(done =>
			ResetUsageSelector({
				accounts,
				onSelect: account => {
					done();
					void this.#redeemReset(account);
				},
				onCancel: done,
			}),
		);
	}

	async #redeemReset(account: ResetUsageAccount): Promise<void> {
		this.ctx.showStatus(
			`Spending 1 saved reset for ${sanitizeText(account.label.replace(/[\r\n\t]+/g, " "))} (${account.providerLabel})…`,
			{ dim: true },
		);
		let outcome: ResetCreditRedeemOutcome;
		try {
			outcome = await this.ctx.session.redeemResetCredit(account.target);
		} catch (error) {
			this.ctx.showError(
				sanitizeText(
					`Reset failed for ${account.label}: ${error instanceof Error ? error.message : String(error)}`.replace(
						/[\r\n\t]+/g,
						" ",
					),
				),
			);
			return;
		}
		const message = sanitizeText(describeRedeemOutcome(outcome, account.label).replace(/[\r\n\t]+/g, " "));
		if (outcome.ok) {
			this.ctx.showStatus(message);
			// Refresh the status-line usage so the freshly-reset window shows.
			this.ctx.statusLine.refresh();
		} else {
			this.ctx.showWarning(message);
		}
	}

	async showDebugSelector(): Promise<void> {
		const { DebugSelector } = await import("../../debug");
		this.#showInEditorArea(
			done => DebugSelector({ host: this.ctx, onDone: done }),
			// The hook card's `list` in Tern, the sheet's `picker` on terminal rows.
			root => firstOfKind(root, "list", "picker"),
		);
	}

	/** Run debug tool `id` without the menu (`/debug <tool>`); closing its viewer returns to the session. */
	async runDebugTool(id: string): Promise<void> {
		if (!isDebugTool(id)) {
			this.ctx.showWarning(`Unknown debug tool "${id}"; /debug lists them`);
			return;
		}
		// Loaded on use, like the menu above: the tools pull in profiling and report bundling.
		const { DebugTools } = await import("../../debug");
		await new DebugTools(this.ctx).run(id);
	}

	/** Open the `/effort` picker for the viewed session (the focused subagent's, else main). */
	showThinkingSelector(): void {
		const viewed = this.ctx.viewSession;
		const configured = viewed.configuredThinkingLevel();
		this.#showInEditorArea(done =>
			ThinkingSelector({
				current: configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured,
				levels: viewed.getAvailableEffortSelectors(),
				onSelect: level => {
					done();
					// thinking_level_changed refreshes the status line and editor border.
					this.ctx.viewSession.setThinkingLevel(level);
				},
				onCancel: done,
			}),
		);
	}

	showAgentHub(
		observers: SessionObserverRegistry,
		options?: AgentHubOpenOptions,
		transcriptActions?: ViewerTranscriptActions,
	): void {
		// A repeat request reuses the open hub, still honoring its deep link (`/hub` → activity).
		const reuseOpenHub = (): boolean => {
			// A transcript request needs this call's opener: mount a fresh hub for it.
			if (options?.transcript || !this.#focusOpenMenu("agent-hub")) return false;
			if (options?.initialSection) this.#agentHub?.showSection(options.initialSection);
			return true;
		};
		if (reuseOpenHub()) return;
		const hubKeys = [
			...this.ctx.keybindings.keysFor("app.agents.hub"),
			...this.ctx.keybindings.keysFor("app.session.observe"),
		];
		const remote = this.ctx.collabGuest?.hubRemote;
		const sessionFile = this.ctx.sessionManager.getSessionFile() ?? null;
		const runtime = createAgentHubRuntime({
			settings: this.ctx.settings,
			registry: this.ctx.collabGuest?.agentRegistry,
			remote,
			sessionFile,
			sessionId: this.ctx.sessionManager.getSessionId(),
		});
		const size = this.ctx.shell.size;
		let cancelled = false;

		const show = (): void => {
			// Another open mounted while discovery was pending: keep that one.
			if (cancelled || reuseOpenHub()) return;
			const menu = this.#claimMenu("agent-hub");
			let viewer: OverlayHandle | undefined;
			const done = () => {
				viewer?.close();
				menu.handle?.close();
			};
			const openTranscript = (agentId: string, entryId?: string): void => {
				viewer?.close();
				const model = new AgentTranscriptViewerModel({
					agentId,
					transcript: runtime.transcript,
					registry: runtime.registry,
					remote,
					observers,
					lifecycle: () => AgentLifecycleManager.global(),
					terminalRows: () => size().rows,
					expandKeys: this.ctx.keybindings.keysFor("app.tools.expand"),
					hubKeys,
					onClose: () => viewer?.close(),
					onHubClose: done,
					initialEntryId: entryId,
					actions: transcriptActions,
					hour12: this.ctx.shell.hour12,
					inspectShell: source => presentShellInspector(this.ctx.shell, source),
					obfuscator: remote
						? undefined
						: () => {
								const session = AgentRegistry.global().get(agentId)?.session;
								return session && isLocalAgentSession(session) ? session.obfuscator : undefined;
							},
					settings: this.ctx.settings,
				});
				viewer = this.#showScreen(() => fullscreenMenuView("agent-transcript", AgentTranscriptViewer({ model })), {
					focus: transcriptFocus,
					onClose: () => {
						viewer = undefined;
						model.dispose();
					},
				});
			};
			this.#showFullscreenMenu(
				"agent-hub",
				menu,
				() =>
					AgentHub({
						...runtime,
						observers,
						hubKeys,
						initialSection: options?.initialSection,
						rows: () => size().rows,
						focusAgent: id => this.ctx.focusAgentSession(id),
						openTranscript,
						remote,
						sessionFile,
						onDone: done,
						ref: hub => {
							this.#agentHub = hub;
							// The editor's double-← gesture that opened the hub consumed the first tap:
							// the next single ← dismisses it.
							if (options?.armCloseTap) hub.armCloseTap();
						},
					}),
				{
					focus: screen => firstOfKind(screen, "picker"),
					onClose: () => {
						this.#agentHub = undefined;
						viewer?.close();
					},
				},
			);
			if (options?.transcript) openTranscript(options.transcript);
		};

		// The double-← gesture stays inert when neither live nor saved subagents
		// exist, so the gate waits for the saved-agent scan before deciding.
		if (!options?.requireContent || this.#hubHasAgents(runtime, observers)) {
			show();
			return;
		}
		void runtime
			.loadPersisted(() => !cancelled)
			.catch((error: unknown) => logger.warn("Failed to register persisted subagents", { error }))
			.then(() => {
				if (this.#hubHasAgents(runtime, observers)) show();
				else cancelled = true;
			});
	}

	/** Whether the hub would list any agent of this session (live or saved). */
	#hubHasAgents(
		runtime: Pick<AgentHubProps<AgentRef>, "registry" | "inSession">,
		observers: SessionObserverRegistry,
	): boolean {
		if (observers.getSessions().length > 0) return true;
		return runtime.registry.list().some(ref => ref.id !== MAIN_AGENT_ID && (runtime.inSession?.(ref) ?? true));
	}
}

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The fullscreen /models hub as a `lg` picker sheet: the sidebar is the
 * picker's scopes (Roles, All models, providers), the model list or the
 * Roles view its rows, the open chip strip or name field its `strip`, the
 * selection's facts its side preview. State and behaviour live in
 * {@link ModelHubState}; the terminal look is `omp.model-hub`.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { computed, effect, type JSXNode, onCleanup } from "@oh-my-pi/pi-tui";
import type {
	TspPickerAction,
	TspPickerColumn,
	TspPickerGroup,
	TspPickerItem,
	TspPickerProps,
	TspPickerScope,
	TspSpan,
} from "@oh-my-pi/pi-wire";
import {
	MODEL_PICKER_COLUMNS,
	type ModelBrowserItem,
	providerMark,
	thinkingDotToken,
} from "../../../modes/view-model/overlays/model-browser";
import type {
	ModelHubCallbacks,
	ModelHubOptions,
	ModelHubRegistry,
	ModelHubSource,
	ScopedModelItem,
} from "../../../modes/view-model/overlays/model-hub";
import { getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import "../../styles/pickers/model-hub";
import { compactionNotice, type ModelHubTerm, nameNotice } from "../../styles/pickers/model-hub";
import { modelPreview } from "./model-browser";
import {
	capStripReach,
	compactionConfirmPending,
	MODEL_KIND_LABELS,
	MODEL_KIND_TABS,
	ModelHubState,
	ROLE_TABS,
	type RolesAction,
	type RolesRow,
	rolesRowKey,
	type StripState,
	TASK_CAP_LAYER_LABELS,
	TASK_MODEL_STATUS_NOTES,
} from "./model-hub-state";
import { closeAction, pickerAction } from "./select-sheet";
import { confirmKbd } from "../../keys/hints";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";

/** Fact columns of the Roles view. */
const ROLE_PICKER_COLUMNS: readonly TspPickerColumn[] = [
	{ id: "model", head: "Model", format: "text", priority: 2 },
	{ id: "thinking", head: "Thinking", format: "dim", priority: 1 },
];

export interface ModelHubProps {
	readonly source: ModelHubSource;
	readonly registry: ModelHubRegistry;
	readonly scopedModels: ReadonlyArray<ScopedModelItem>;
	readonly callbacks: ModelHubCallbacks;
	readonly options?: ModelHubOptions;
	/** Terminal height (the hub fills it; default 40 rows). */
	readonly terminalRows?: () => number;
	/** Terminal width: a wide one shows the frontier chart in the preview (default none). */
	readonly terminalColumns?: () => number;
	/** Receives the hub's state (hosts call `refreshAfterExternalMutation` after async writes). */
	readonly onState?: (hub: ModelHubState) => void;
}

/** The sidebar as picker scopes: Roles, All models, Task models, then signed-in and signed-out providers. */
function pickerScopes(hub: ModelHubState): TspPickerScope[] {
	const counts = hub.searchCounts;
	const oauth = new Set(getOAuthProviders().map(provider => provider.id));
	const scopes: TspPickerScope[] = [];
	for (const entry of hub.entries) {
		switch (entry.kind) {
			case "separator":
				break;
			case "roles":
				scopes.push({ id: entry.id, label: "Roles", icon: "sparkles", count: hub.visibleRoleIds().length });
				break;
			case "all": {
				const count = counts ? hub.searchTotal : hub.availableItems.length;
				scopes.push({ id: entry.id, label: "All models", icon: "list", count });
				break;
			}
			case "task":
				scopes.push({ id: entry.id, label: "Task models", icon: "check", count: Number(entry.annotation ?? 0) });
				break;
			case "recent": {
				const count = counts ? hub.recentSearchCount : hub.recentItems.length;
				scopes.push({ id: entry.id, label: "Recent", icon: "clock", count });
				break;
			}
			case "provider": {
				const providerId = entry.providerId ?? entry.label;
				const mark = providerMark(providerId);
				if (entry.locked) {
					const envVars = hub.envVarsOf(providerId);
					scopes.push({
						id: entry.id,
						label: entry.label,
						mark,
						group: "Not signed in",
						disabled: oauth.has(providerId)
							? "Sign in with /login"
							: envVars.length > 0
								? `Set ${envVars.join(" or ")} to sign in`
								: "Add an API key in config to sign in",
						dot: "muted",
					});
					break;
				}
				const dot = providerDot(hub, providerId);
				scopes.push({
					id: entry.id,
					label: entry.label,
					mark,
					group: "Providers",
					count: counts ? (counts.get(providerId) ?? 0) : Number(entry.annotation ?? 0),
					...(dot ? { dot } : {}),
				});
				break;
			}
		}
	}
	return scopes;
}

const DISCOVERY_DOTS: Readonly<Record<string, TspPickerScope["dot"]>> = {
	ok: "success",
	cached: "warning",
	empty: "warning",
	unavailable: "error",
	unauthenticated: "muted",
};

/** Discovery state as a scope dot: refreshing, ok, cached/empty, unavailable, signed out. */
function providerDot(hub: ModelHubState, providerId: string): TspPickerScope["dot"] {
	if (hub.isRefreshing(providerId)) return "pending";
	const status = hub.registry.getProviderDiscoveryState(providerId)?.status;
	return status && Object.hasOwn(DISCOVERY_DOTS, status) ? DISCOVERY_DOTS[status] : undefined;
}

/** `actions` without the ones the view leaves out. */
function present(actions: readonly (TspPickerAction | undefined)[]): TspPickerAction[] {
	return actions.filter((action): action is TspPickerAction => action !== undefined);
}

/** The action bar for the current view; each button runs the path of the key it shows. */
function pickerActions(hub: ModelHubState): TspPickerAction[] {
	const strip = hub.strip;
	if (hub.assignmentPending) return [closeAction()];
	if (strip) {
		const apply =
			strip.kind === "name"
				? strip.purpose === "compaction"
					? pickerAction(
							"compactionPoint",
							compactionConfirmPending(strip) ? "Accept compaction point" : "Set compaction point",
							"enter",
							{ primary: true },
						)
					: pickerAction(
							strip.purpose === "preset" ? "presetName" : "roleName",
							strip.purpose === "preset" ? "Save preset" : "Create role",
							"enter",
							{ primary: true },
						)
				: pickerAction(
						"stripApply",
						strip.kind === "thinking"
							? "Apply"
							: strip.kind === "scope"
								? "Save to scope"
								: strip.kind === "cap"
									? "Set effort cap"
									: "Assign / clear",
						"enter",
						{ primary: true },
					);
		return [apply, closeAction(strip.kind === "thinking" ? "Keep" : "Cancel")];
	}
	const entry = hub.activeEntry();
	const refresh =
		entry.kind === "provider" && !entry.locked ? pickerAction("refresh", "Refresh provider", "f5") : undefined;
	const manage = hub.manageUrl() ? pickerAction("manage", "Manage access", "f6") : undefined;
	const icon = hub.iconProviderId() ? pickerAction("icon", "Set icon", "f7") : undefined;
	const assigning = hub.assigning;
	if (assigning !== null) {
		const label =
			assigning.kind === "fallback"
				? "Pick fallback"
				: assigning.kind === "fallbackKey"
					? "Pick protected model"
					: assigning.kind === "taskModel"
						? "Add task model"
						: "Assign";
		return present([pickerAction("assign", label, confirmKbd(), { primary: true }), refresh, closeAction("Cancel")]);
	}
	if (hub.rolesView()) {
		const row = hub.rolesRows[hub.roleIndex];
		// A live query takes the letter keys: those buttons keep working without keycaps.
		const searching = hub.browser.query.length > 0;
		const action = (id: RolesAction, label: string, key: string, primary = false): TspPickerAction =>
			pickerAction(
				`roles:${id}`,
				label,
				searching && key !== "enter" ? undefined : key,
				primary ? { primary: true } : undefined,
			);
		const compaction =
			hub.callbacks.onCompactionPointChange && hub.roleRowModel()
				? action("compaction", "Compaction limit", "k")
				: undefined;
		const actions: (TspPickerAction | undefined)[] = [];
		switch (row?.kind) {
			case "role": {
				const assigned = hub.roles[row.role];
				// Task models has no role names or presets: n adds a task model, and only while the list is editable.
				const taskView = hub.taskView();
				actions.push(
					action("pick", "Pick model", "enter", true),
					action("fallback", "Add fallback", "f"),
					assigned && !assigned.autoSelected ? action("clear", "Clear", "x") : undefined,
					hub.roleThinkingTarget(row.role) ? action("thinking", "Thinking", "t") : undefined,
					compaction,
					action("cycle", hub.cycleOrder().includes(row.role) ? "Leave cycle" : "Add to cycle", "c"),
					taskView
						? hub.taskAllowEditable()
							? action("new", "Add task model", "n")
							: undefined
						: action("new", "New role", "n"),
					!taskView && hub.callbacks.onSavePreset ? action("save", "Save preset", "s") : undefined,
					!taskView && hub.presets().names.length > 0 ? action("nextPreset", "Next preset", "p") : undefined,
				);
				break;
			}
			case "fallback":
				actions.push(
					action("pick", "Replace", "enter", true),
					action("fallback", "Add another", "f"),
					action("clear", "Remove", "x"),
					hub.resolveFallbackEntry(row.role, row.chainIndex) ? action("thinking", "Thinking", "t") : undefined,
					compaction,
					action("earlier", "Earlier", "["),
					action("later", "Later", "]"),
				);
				break;
			case "chainKey":
				actions.push(action("pick", "Add fallback", "enter", true), action("clear", "Clear chain", "x"));
				break;
			case "newFallback":
				actions.push(action("pick", "New fallback chain", "enter", true));
				break;
			case "newRole":
				actions.push(action("pick", "New role", "enter", true));
				break;
			case "taskModel": {
				const info = hub.taskModelInfo(row.entry);
				const exact = info.model !== undefined;
				actions.push(
					exact ? action("pick", "Task default", "enter", true) : undefined,
					exact && !info.capShadowedBy ? action("thinking", "Effort cap", "t") : undefined,
					hub.taskAllowEditable() ? action("clear", "Remove", "x") : undefined,
					compaction,
					hub.taskAllowEditable() ? action("new", "Add model", "n") : undefined,
				);
				break;
			}
			case "newTaskModel":
				actions.push(action("pick", "Add task model", "enter", true));
				break;
		}
		return present([...actions, closeAction()]);
	}
	if (hub.lockedView())
		return present([
			entry.oauth ? pickerAction("login", "Log in", confirmKbd(), { primary: true }) : undefined,
			icon,
			closeAction(),
		]);
	return present([
		pickerAction(
			"assign",
			"Assign role",
			"enter",
			hub.browser.pickerSelected ? { primary: true } : { primary: true, disabled: "No model selected" },
		),
		refresh,
		manage,
		icon,
		closeAction(hub.browser.query.length > 0 ? "Clear search" : undefined),
	]);
}

/** The open strip as the picker's chip strip (or its name field). */
function pickerStrip(hub: ModelHubState, strip: StripState): NonNullable<TspPickerProps["strip"]> {
	if (strip.kind === "name") {
		if (strip.purpose === "compaction") {
			const notice = compactionNotice(hub, strip);
			return {
				label: [
					{ s: "mono", t: strip.model.id },
					{ s: "muted", t: " limit " },
					{ s: "mono", t: strip.field.text },
					{ s: "accent", t: "▏" },
					{ s: notice.style, t: `  ${notice.text}` },
				],
				items: [],
			};
		}
		const notice = nameNotice(strip);
		return {
			label: [
				{ s: "muted", t: strip.purpose === "preset" ? "Preset name " : "New role name " },
				{ s: "mono", t: strip.field.text },
				{ s: "accent", t: "▏" },
				{ s: notice.style, t: `  ${notice.text}` },
			],
			items: [],
		};
	}
	let label: TspSpan[];
	if (strip.kind === "role") {
		// The second step of "New fallback chain…" reuses the role strip with key chips only.
		label = strip.chips.every(chip => chip.label.startsWith("for "))
			? [{ s: "muted", t: "New fallback chain" }]
			: [
					{ s: "muted", t: "Assign " },
					{ s: "mono", t: strip.item.id },
					{ s: "muted", t: " to" },
				];
	} else if (strip.kind === "cap") {
		const reach = capStripReach(strip.alsoCaps);
		label = [
			{ s: "muted", t: "Effort cap for " },
			{ s: "mono", t: strip.key },
			...(reach ? [{ s: "warning", t: ` (${reach})` }] : []),
		];
	} else {
		const info = hub.source.getRoleInfo(strip.role ?? "");
		label = [
			{ s: "muted", t: strip.kind === "thinking" ? "Thinking for " : "Save " },
			{ s: "strong", t: (info.tag ?? strip.role ?? "").toLowerCase() },
			{ s: "muted", t: " · " },
			{ s: "mono", t: strip.item.id },
			...(strip.kind === "scope" ? [{ s: "muted", t: " to" }] : []),
		];
	}
	return {
		label,
		items: strip.chips.map((chip, index) => {
			const assigned = chip.role ? hub.roles[chip.role] : undefined;
			const level =
				chip.action === "thinking"
					? chip.thinkingLevel
					: chip.action === "unassign" && assigned && !assigned.autoSelected
						? assigned.thinkingLevel
						: undefined;
			const dot = level !== undefined ? thinkingDotToken(level) : undefined;
			const on =
				chip.action === "unassign" ||
				(strip.kind === "cap" && chip.effort === strip.initial) ||
				(strip.kind === "thinking" &&
					chip.thinkingLevel !== undefined &&
					chip.thinkingLevel === strip.initialThinkingLevel);
			return { id: String(index), label: chip.label, ...(on ? { on: true } : {}), ...(dot ? { dot } : {}) };
		}),
		selected: String(strip.index),
	};
}

/** Roles-view rows as picker items. */
function rolePickerItems(hub: ModelHubState): TspPickerItem[] {
	const cycle = hub.cycleOrder();
	const items: TspPickerItem[] = [];
	hub.rolesRows.forEach((row, index) => {
		const id = rolesRowKey(row, index);
		switch (row.kind) {
			case "separator":
				return;
			case "newRole":
				items.push({ id, label: "New role…", icon: "plus", tone: "muted" });
				return;
			case "newFallback":
				items.push({ id, label: "New fallback chain…", icon: "plus", tone: "muted" });
				return;
			case "newTaskModel":
				items.push({ id, label: "Add task model…", icon: "plus", tone: "muted" });
				return;
			case "taskModel": {
				// A plain model id; the effort cap shows in the preview, the Thinking column stays empty.
				const info = hub.taskModelInfo(row.entry);
				items.push({
					id,
					label: sanitizeDisplaySingleLine(row.entry),
					mono: true,
					// The detail column is narrow in native hosts; the preview carries the long note.
					...(info.status === "granted"
						? {}
						: { detail: TASK_MODEL_STATUS_NOTES[info.status].short, tone: "muted" as const }),
				});
				return;
			}
			case "chainKey":
				items.push({ id, label: row.role, mono: true, icon: "git-branch", detail: "fallback chain" });
				return;
			case "fallback":
				items.push({ id, label: row.selector, mono: true, depth: 1, detail: `fallback ${row.chainIndex + 1}` });
				return;
			case "role":
				break;
		}
		const info = hub.source.getRoleInfo(row.role);
		const tag = info.tag ?? info.name ?? row.role;
		const assignment = hub.roles[row.role];
		const facts: Record<string, string> = {};
		if (assignment) {
			const selector = `${assignment.model.provider}/${assignment.model.id}`;
			facts.model = assignment.autoSelected ? `auto → ${selector}` : selector;
			if (assignment.thinkingLevel !== ThinkingLevel.Inherit)
				facts.thinking = getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label;
		} else facts.model = "—";
		const stop = cycle.indexOf(row.role);
		items.push({
			id,
			label: tag,
			...(info.name && info.name !== tag ? { detail: info.name } : {}),
			facts,
			...(assignment && !assignment.autoSelected ? {} : { tone: "muted" as const }),
			...(stop >= 0
				? {
						badges: [
							{
								text: `cycle ${stop + 1}`,
								tone: "accent" as const,
								title: `Stop ${stop + 1} of the quick-switch cycle`,
							},
						],
					}
				: {}),
		});
	});
	return items;
}

/** Roles-view order: separators become group heads (chat roles, kind roles, model fallback chains). */
function rolePickerOrder(hub: ModelHubState): (string | TspPickerGroup)[] {
	if (hub.taskView()) {
		const order: (string | TspPickerGroup)[] = [{ group: "taskRole", label: "Task role", count: 1 }];
		const picks = { group: "task", label: "Per-call models · per-call picks don't fall back", count: 0 };
		hub.rolesRows.forEach((row, index) => {
			if (row.kind === "separator") order.push(picks);
			else order.push(rolesRowKey(row, index));
			if (row.kind === "taskModel") picks.count++;
		});
		return order;
	}
	const order: (string | TspPickerGroup)[] = [];
	let head: { group: string; label: string; count: number } | undefined;
	const open = (group: string, label: string): void => {
		head = { group, label, count: 0 };
		order.push(head);
	};
	open(hub.roleTab === "kind" ? "kind" : "chat", hub.roleTab === "kind" ? "Kind roles" : "Chat roles");
	hub.rolesRows.forEach((row, index) => {
		if (row.kind === "separator") {
			if (hub.rolesRows[index - 1]?.kind === "newRole") open("chains", "Model fallback chains");
			else open("kind", "Kind roles");
			return;
		}
		order.push(rolesRowKey(row, index));
		// Heads count roles and chains, not their entries or the "new" rows.
		if (head && (row.kind === "role" || row.kind === "chainKey")) head.count++;
	});
	return order;
}

function itemOf(model: ModelBrowserItem["model"]): ModelBrowserItem {
	return { provider: model.provider, id: model.id, model, selector: `${model.provider}/${model.id}` };
}

/** The selected Roles row's preview: its model's facts and its fallback chain. */
function rolePreview(hub: ModelHubState, row: RolesRow | undefined): JSXNode[] {
	const children: JSXNode[] = [];
	const chain = (key: string): void => {
		const entries = hub.fallbackChains()[key] ?? [];
		if (entries.length === 0) return;
		children.push(
			<section head="Fallback chain">
				<md text={entries.map((selector, index) => `${index + 1}. \`${selector}\``).join("\n")} />
			</section>,
		);
	};
	switch (row?.kind) {
		case "role": {
			const info = hub.source.getRoleInfo(row.role);
			const assignment = hub.roles[row.role];
			if (assignment) {
				children.push(...modelPreview(hub.browser, itemOf(assignment.model), "full", hub.currentSelector));
				children.push(
					<kv
						items={[
							{ k: [{ s: "muted", t: "Role" }], v: info.name },
							{
								k: [{ s: "muted", t: "Thinking" }],
								v: getConfiguredThinkingLevelMetadata(assignment.thinkingLevel).label,
							},
							{ k: [{ s: "muted", t: "Source" }], v: assignment.autoSelected ? "auto-selected" : "configured" },
						]}
					/>,
				);
			} else {
				children.push(
					<text role="omp.picker.title" text={info.name} />,
					<text spans={[{ s: "muted", t: "Not assigned; no available model fits this role." }]} wrap="word" />,
				);
			}
			chain(row.role);
			break;
		}
		case "fallback": {
			const resolved = hub.resolveFallbackEntry(row.role, row.chainIndex);
			if (resolved) children.push(...modelPreview(hub.browser, resolved.item, "full", hub.currentSelector));
			else children.push(<text spans={[{ s: "mono", t: row.selector }]} role="omp.picker.title" />);
			chain(row.role);
			break;
		}
		case "chainKey":
			children.push(<text spans={[{ s: "mono", t: row.role }]} role="omp.picker.title" />);
			chain(row.role);
			break;
		case "newRole":
			children.push(
				<text role="omp.picker.title" text="New role" />,
				<text spans={[{ s: "muted", t: "Name a custom role, then pick the model it runs on." }]} wrap="word" />,
			);
			break;
		case "newFallback":
			children.push(
				<text role="omp.picker.title" text="New fallback chain" />,
				<text
					spans={[{ s: "muted", t: "Pick the model (or provider) a new retry fallback chain protects." }]}
					wrap="word"
				/>,
			);
			break;
		case "taskModel": {
			const info = hub.taskModelInfo(row.entry);
			if (info.model) children.push(...modelPreview(hub.browser, itemOf(info.model), "full", hub.currentSelector));
			else
				children.push(
					<text spans={[{ s: "mono", t: sanitizeDisplaySingleLine(row.entry) }]} role="omp.picker.title" />,
				);
			children.push(
				<kv
					items={[
						{ k: [{ s: "muted", t: "Task default" }], v: info.isDefault ? "yes" : "no" },
						...(info.status === "granted"
							? []
							: [
									{
										k: [{ s: "muted" as const, t: "Per-call pick" }],
										v: TASK_MODEL_STATUS_NOTES[info.status].long,
									},
								]),
						{
							k: [{ s: "muted", t: "Effort cap" }],
							v: `${info.cap ? `${info.cap.effort}${info.cap.own ? "" : " (from task.maxEffort or a pattern)"}` : "none"}${info.capShadowedBy ? ` · set by ${TASK_CAP_LAYER_LABELS[info.capShadowedBy]}, read-only here` : ""}`,
						},
						...(hub.strip?.kind === "cap" && hub.strip.alsoCaps.length > 0
							? [{ k: [{ s: "muted" as const, t: "Cap also applies to" }], v: hub.strip.alsoCaps.join(", ") }]
							: []),
					]}
				/>,
			);
			break;
		}
		case "newTaskModel":
			children.push(
				<text role="omp.picker.title" text="Add task model" />,
				<text spans={[{ s: "muted", t: hub.taskFootnote() }]} wrap="word" />,
			);
			break;
	}
	return children;
}

/** A signed-out provider's preview: how to sign in and its catalog. */
function lockedPreview(hub: ModelHubState): JSXNode[] {
	const entry = hub.activeEntry();
	const children: JSXNode[] = [
		<text role="omp.picker.title" text={entry.label} />,
		<text spans={[{ s: "muted", t: hub.lockedMessage(entry) }]} wrap="word" />,
	];
	const count = entry.catalogCount ?? 0;
	const models = hub.lockedCatalog(entry);
	if (count > 0 && !hub.scoped)
		children.push(
			<section head={`${count} models in catalog`}>
				<md text={models.map(model => `- \`${model.id}\``).join("\n")} />
			</section>,
		);
	return children;
}

/** The hub's native props for the current view. */
function hubProps(hub: ModelHubState): TspPickerProps {
	hub.version();
	const entry = hub.activeEntry();
	const rolesView = hub.rolesView();
	const strip = hub.strip;
	const subtitle = (): TspPickerProps["subtitle"] => {
		if (hub.assignmentPending) return "Applying model…";
		const assigning = hub.assigning;
		if (assigning !== null) {
			if (assigning.kind === "taskModel") return "Adding a task model — pick the model";
			if (assigning.kind === "fallbackKey") return "New fallback chain — pick the model it protects";
			const info = hub.source.getRoleInfo(assigning.role);
			const verb =
				assigning.kind === "role"
					? "Assigning"
					: assigning.index === null
						? "Adding fallback for"
						: "Replacing fallback of";
			const scope = assigning.kind === "role" && hub.source.modelRoleStorage === "session" ? " (this session)" : "";
			return [{ t: `${verb} ` }, { s: "strong", t: `${info.tag ?? info.name ?? assigning.role}${scope}` }];
		}
		if (hub.configError && entry.kind !== "provider") return [{ s: "error", t: hub.configError }];
		if (entry.kind === "provider" && hub.isRefreshing(entry.providerId))
			return `${entry.label} · refreshing model list…`;
		const manageUrl = hub.manageUrl(entry);
		if (manageUrl && entry.providerId) {
			const off = hub.accessOff(entry.providerId);
			return [
				{ s: off ? "warning" : "muted", t: off ? "Off for this account · " : "On · " },
				{ s: "muted", t: `F6 manages access at ${manageUrl}` },
			];
		}
		if (hub.taskView()) return hub.taskSummary();
		if (!rolesView) return hub.scoped ? "--models scope" : undefined;
		const roleHint =
			hub.source.modelRoleStorage === "session"
				? `Role edits: this session${hub.scoped ? " · --models scope" : ""}`
				: hub.scoped
					? "--models scope"
					: "Cleared roles fall back to auto-selection";
		const presets = hub.presets();
		if (presets.names.length > 0)
			return [
				{ s: "muted", t: "Preset " },
				presets.active ? { s: "strong", t: presets.active } : { s: "muted", t: "custom" },
				{ s: "muted", t: ` · ${roleHint}` },
			];
		return roleHint;
	};
	const base: TspPickerProps = {
		title: "Models",
		subtitle: subtitle(),
		icon: "cpu",
		noun: hub.taskView() ? "task models" : rolesView ? "roles" : "models",
		size: "lg",
		layout: "rows",
		preview: "side",
		// The Roles rows' letter commands own printable keys until a query is live.
		query: rolesView && hub.browser.query.length === 0 ? null : hub.browser.query,
		cursor: hub.browser.cursor,
		placeholder: "Search models…",
		scopes: pickerScopes(hub),
		scope: entry.id,
		actions: pickerActions(hub),
		strip: strip ? pickerStrip(hub, strip) : null,
		focus: strip ? "strip" : hub.focus === "scope" ? "scopes" : "list",
	};
	if (rolesView) {
		const row = hub.rolesRows[hub.roleIndex];
		return {
			...base,
			// The Task models view has no tabs; Roles keeps its all/chat/kinds tabs.
			...(hub.taskView()
				? {}
				: {
						tabs: ROLE_TABS.map(tab => ({
							id: tab,
							label: tab === "all" ? "All" : tab === "chat" ? "Chat" : "Kinds",
							count: hub
								.visibleRoleIds()
								.filter(role => tab === "all" || hub.source.getRoleInfo(role).section === tab).length,
						})),
						tab: hub.roleTab,
					}),
			columns: ROLE_PICKER_COLUMNS,
			items: rolePickerItems(hub),
			order: rolePickerOrder(hub),
			selected: row && row.kind !== "separator" ? rolesRowKey(row, hub.roleIndex) : null,
			total: hub.allRolesRowCount(),
		};
	}
	const catalogue = hub.browser.pickerItems(hub.availableItems);
	const current = hub.currentSelector;
	if (hub.lockedView())
		return {
			...base,
			columns: MODEL_PICKER_COLUMNS,
			...catalogue,
			order: [],
			selected: null,
			total: entry.catalogCount ?? 0,
			empty: hub.lockedMessage(entry),
			...(current ? { current: [current] } : {}),
		};
	const query = hub.browser.query.trim();
	const grouping = {
		providers: entry.kind === "all" && query.length === 0,
		rest: entry.kind === "provider" ? entry.label : query ? "Matches" : "All models",
	};
	const view = hub.browser.pickerOrder(grouping);
	const refreshing = hub.catalogRefreshing || (entry.kind === "provider" && hub.isRefreshing(entry.providerId));
	const state =
		view.count > 0 || query
			? "ready"
			: refreshing
				? "loading"
				: hub.configError && !hub.assigning
					? "error"
					: "ready";
	const kindCounts = new Map<string, number>();
	for (const item of hub.candidateItems) {
		const kind = modelKind(item.model);
		kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + 1);
	}
	return {
		...base,
		tabs: MODEL_KIND_TABS.map(kind => ({
			id: kind,
			label: MODEL_KIND_LABELS[kind],
			count: kind === "all" ? hub.candidateItems.length : (kindCounts.get(kind) ?? 0),
		})),
		tab: hub.modelKindTab,
		...hub.browser.pickerRows(catalogue, grouping, current),
		state,
		...(state === "error" && hub.configError ? { message: hub.configError } : {}),
		empty:
			hub.emptyStateMessage()?.trim() ??
			(entry.kind === "provider" ? `No models from ${entry.label} yet` : "No models available in this scope"),
	};
}

/**
 * Pane columns from which the hub draws the frontier chart in its preview. Tern keeps the preview
 * beside the rows only on a sheet at least 980px wide (narrower, it moves under the rows, then
 * hides): about 120 columns of a default-size font, so a narrower pane keeps the rows whole.
 */
const CHART_MIN_COLUMNS = 120;

/** The side preview for the current view; on All models a wide pane leads it with the frontier chart. */
function hubPreview(hub: ModelHubState, columns: number): JSXNode[] {
	hub.version();
	if (hub.rolesView()) return rolePreview(hub, hub.rolesRows[hub.roleIndex]);
	if (hub.lockedView()) return lockedPreview(hub);
	const selected = hub.browser.selected();
	const facts = selected ? modelPreview(hub.browser, selected, "full", hub.currentSelector) : [];
	return hub.activeEntry().kind === "all" && columns >= CHART_MIN_COLUMNS
		? [...frontierPreview(hub, selected), ...facts]
		: facts;
}

/** The scope's models' price vs Int, role holders tagged with their roles, the selected model ringed. */
function frontierPreview(hub: ModelHubState, selected: ModelBrowserItem | undefined): JSXNode[] {
	const chart = hub.frontierChart();
	if (chart.points.length === 0) return [];
	return [
		<chart
			key="frontier"
			kind="scatter"
			frontier="up-left"
			size="lg"
			xLog
			xUnit="$"
			xLabel="$/M"
			yLabel="Int"
			points={chart.points}
			selected={selected ? chart.pointIds.get(selected.selector) : undefined}
			onSelect={id => hub.selectFrontierPoint(id)}
		/>,
	];
}

export function ModelHub(props: ModelHubProps): JSXNode {
	const hub = new ModelHubState(props.source, props.registry, props.scopedModels, props.callbacks, {
		...props.options,
		terminalRows: props.terminalRows,
	});
	props.onState?.(hub);
	onCleanup(() => hub.dispose());
	effect(() => hub.browser.setMaxVisible(hub.contentRows() - 7));
	const term: ModelHubTerm = { role: "omp.model-hub", hub };
	// One computation per change: `pickerItems` tracks which rows went out whole.
	const shown = computed(() => hubProps(hub));
	const prop =
		<K extends keyof TspPickerProps>(key: K) =>
		(): TspPickerProps[K] =>
			shown()[key];
	return (
		<picker
			title={prop("title")}
			subtitle={prop("subtitle")}
			icon={prop("icon")}
			noun={prop("noun")}
			size={prop("size")}
			layout={prop("layout")}
			preview={prop("preview")}
			query={prop("query")}
			cursor={prop("cursor")}
			placeholder={prop("placeholder")}
			scopes={prop("scopes")}
			scope={prop("scope")}
			actions={prop("actions")}
			strip={prop("strip")}
			focus={prop("focus")}
			tabs={prop("tabs")}
			tab={prop("tab")}
			columns={prop("columns")}
			items={prop("items")}
			itemsAdd={prop("itemsAdd")}
			itemsDel={prop("itemsDel")}
			order={prop("order")}
			hits={prop("hits")}
			selected={prop("selected")}
			current={prop("current")}
			total={prop("total")}
			state={prop("state")}
			message={prop("message")}
			empty={prop("empty")}
			term={term}
			onKey={key => hub.handleKey(key)}
			onSelect={item => hub.handleEvent({ type: "select", item })}
			onActivate={item => hub.handleEvent({ type: "activate", item })}
			onAction={(act, event) => hub.handleEvent({ type: "action", act, value: event.value })}
		>
			{() => hubPreview(hub, props.terminalColumns?.() ?? 0)}
		</picker>
	);
}

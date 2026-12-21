/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { batch, computed, type JSXNode, type KeyEvent, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import { boxRows } from "@oh-my-pi/pi-tui/term/painters/card";
import { offsetBlock } from "@oh-my-pi/pi-tui/term/painters/layout";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspListProps } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel, selectKeyId } from "../../config/keybindings/matchers";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { BUILTIN_PANEL_PERSONAS } from "../../panel/config";
import { panelModelFamily } from "../../panel/lineup";
import {
	PANEL_MAX_MEMBERS,
	type PanelMember,
	type PanelPersona,
	type PanelRole,
	type PanelSettings,
	type PanelStrategy,
	type PanelTaskMode,
} from "../../panel/types";
import { cancelKbd } from "../../ui/keys/hints";
import { ActionButton } from "../../ui/overlays/panels/common";
import { ModelBrowserState } from "../../ui/overlays/pickers/model-browser-state";
import { ModelBrowser } from "../../ui/overlays/pickers/model-browser";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import { createModelBrowserSource } from "../model-browser-source";
import { buildBrowserItems, type ModelBrowserItem, sortModelItems } from "../view-model/overlays/model-browser";

export interface PanelLineupBuilderCallbacks {
	/** Submit the one-off role. A rejection leaves the lineup open for editing. */
	onSubmit: (role: PanelRole) => Promise<void>;
	/** Abort the running panel while preserving any settled member artifacts. */
	onAbort: () => Promise<void>;
	/** Close the builder and restore the editor. */
	onClose: () => void;
	notify: (message: string) => void;
}

export interface PanelLineupBuilderDeps {
	modelRegistry: ModelRegistry;
	settings: Settings;
	/** Session-scoped models replace the registry catalog when non-empty. */
	scopedModels?: ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }>;
}

export interface PanelLineupBuilderContext {
	panelSettings: PanelSettings;
	taskMode: PanelTaskMode;
	request: string;
}

interface DraftMember {
	selector: string;
	model: Model;
	thinking?: ConfiguredThinkingLevel;
	persona?: string;
}

interface Choice {
	id: string;
	label: string;
	detail?: string;
}

type Screen =
	| { kind: "lineup" }
	| { kind: "choices"; choices: readonly Choice[]; hint: string; pick(id: string): void; back(): void }
	| { kind: "model"; browser: ModelBrowserState };

const ROLE = "omp.panel-lineup";
const PREVIEW_REQUEST_LINES = 6;

/** Draw the JSX list and preview side by side in terminal rows. */
defineRolePainter("col", ROLE, (node, cx) => {
	const [title, body, footer] = node.children();
	const width = Math.max(1, cx.width - 4);
	const head = title ? (cx.paint(title, width).rows[0] ?? "") : "";
	const foot = footer ? cx.paint(footer, width) : EMPTY_BLOCK;
	const height = cx.height === undefined ? undefined : Math.max(0, cx.height - foot.rows.length - 3);
	let content = EMPTY_BLOCK;
	if (body?.kind === "row") {
		const [list, preview] = body.children();
		if (list && preview) {
			const sidebar = Math.min(Math.floor(width / 2), Math.max(22, Math.min(42, Math.floor(width * 0.34))));
			const previewWidth = Math.max(1, width - sidebar - 3);
			const left = cx.paint(list, sidebar);
			const right = cx.paint(preview, previewWidth);
			const count = height ?? Math.max(left.rows.length, right.rows.length);
			const maxScroll = Math.max(0, right.rows.length - count);
			const term = node.props() as { term: { previewScroll: number } };
			const start = Math.min(term.term.previewScroll, maxScroll);
			const hits: Hit[] = [
				{ node, row: 0, col: 0, width: sidebar, height: count, item: "sidebar" },
				{ node, row: 0, col: sidebar + 3, width: previewWidth, height: count, item: String(maxScroll) },
				...(left.hits?.filter(hit => hit.row < count) ?? []),
			];
			const divider = cx.theme.fg("dim", cx.theme.symbols.box.vertical);
			const remaining = maxScroll - start;
			const rows = Array.from({ length: count }, (_, i) => {
				const text =
					i === count - 1 && remaining > 0 ? cx.theme.fg("dim", `↓ ${remaining} more`) : right.rows[start + i];
				return `${padTo(left.rows[i] ?? "", sidebar)} ${divider} ${text ?? ""}`;
			});
			content = { rows, hits };
		}
	} else if (body) {
		const block = cx.paint(body, width, height);
		const count = height ?? block.rows.length;
		const selected = body.kind === "list" ? (body.props() as TspListProps).selected : undefined;
		const selectedRow = selected == null ? 0 : (block.hits?.find(hit => hit.item === selected)?.row ?? 0);
		const start = Math.max(0, selectedRow - count + 1);
		content = {
			rows: Array.from({ length: count }, (_, i) => block.rows[start + i] ?? ""),
			hits: block.hits
				?.filter(hit => hit.row >= start && hit.row < start + count)
				.map(hit => ({
					...hit,
					row: hit.row - start,
					height: Math.min(hit.height, start + count - hit.row),
				})),
		};
	}
	const rule = cx.theme.fg("dim", cx.theme.symbols.box.horizontal.repeat(width));
	return {
		rows: boxRows(cx.theme, [...content.rows, rule, ...foot.rows], cx.width, head, "dim"),
		hits: [...(offsetBlock(content, 1, 2).hits ?? []), ...(offsetBlock(foot, content.rows.length + 2, 2).hits ?? [])],
	};
});

defineRoleWidget("col", ROLE, {
	mouse(_node, mouse, _at, cx, hit) {
		if (mouse.action !== "press" || (mouse.button !== "wheel-up" && mouse.button !== "wheel-down")) return false;
		const act = mouse.button === "wheel-up" ? "up" : "down";
		if (hit.item === "sidebar") cx.emit({ type: "action", key: cx.keypath, act, mods: [] });
		else cx.emit({ type: "action", key: cx.keypath, act: `preview-${act}`, value: hit.item, mods: [] });
		return true;
	},
});

function previewLine(text: string, style?: string): JSXNode {
	return <text spans={[{ t: sanitizeText(text), s: style }]} wrap="word" />;
}

/** Edit a one-off lineup. The host mounts this view and owns dispatch and lifecycle. */
export function PanelLineupBuilder({
	deps,
	context,
	callbacks,
}: {
	deps: PanelLineupBuilderDeps;
	context: PanelLineupBuilderContext;
	callbacks: PanelLineupBuilderCallbacks;
}): JSXNode {
	const { taskMode, panelSettings } = context;
	const strategy = signal<PanelStrategy>("independent");
	const members = signal<readonly DraftMember[]>([]);
	const phase = signal<"idle" | "running" | "cancelling">("idle");
	const screen = signal<Screen>({ kind: "lineup" });
	const selected = signal("add");
	const previewScroll = signal(0);
	const otherStrategy = (): PanelStrategy => (strategy() === "independent" ? "personas" : "independent");
	const personaChoices = [
		...Object.entries(panelSettings.personas),
		...Object.entries(BUILTIN_PANEL_PERSONAS).filter(([id]) => !Object.hasOwn(panelSettings.personas, id)),
	].filter(([, persona]) => persona.modes.includes(taskMode));
	const lookupPersona = (id: string): PanelPersona | undefined => {
		if (Object.hasOwn(panelSettings.personas, id)) return panelSettings.personas[id];
		if (Object.hasOwn(BUILTIN_PANEL_PERSONAS, id)) return BUILTIN_PANEL_PERSONAS[id];
		return undefined;
	};
	const request = sanitizeText(context.request.replaceAll("\r\n", "\n").trim());

	const validationIssues = computed(() => {
		const issues: string[] = [];
		const lineup = members();
		if (lineup.length < 2) issues.push(`needs at least 2 members (${lineup.length} configured)`);
		if (strategy() === "personas") {
			lineup.forEach((member, index) => {
				if (member.persona === undefined) {
					issues.push(`member ${index + 1} needs a persona`);
					return;
				}
				const persona = lookupPersona(member.persona);
				if (!persona) issues.push(`member ${index + 1} persona "${member.persona}" is not configured`);
				else if (!persona.modes.includes(taskMode))
					issues.push(`member ${index + 1} persona "${member.persona}" does not support ${taskMode} mode`);
			});
		} else {
			const seen = new Map<string, number>();
			lineup.forEach((member, index) => {
				const family = panelModelFamily(member.model);
				if (!family) {
					issues.push(`member ${index + 1} model has no known family; independent panels need distinct families`);
					return;
				}
				const first = seen.get(family);
				if (first !== undefined)
					issues.push(`members ${first + 1} and ${index + 1} share the "${family}" model family`);
				else seen.set(family, index);
			});
		}
		return issues;
	});

	const lineupChoices = computed(() => {
		const lineup = members();
		const items: Choice[] = [{ id: "strategy", label: `Strategy: ${strategy()}`, detail: `→ ${otherStrategy()}` }];
		lineup.forEach((member, index) => {
			const thinking = `thinking: ${member.thinking ?? "default"}`;
			items.push({
				id: `member:${index}`,
				label: `${index + 1}. ${member.selector}`,
				detail: strategy() === "personas" ? `${thinking} · persona: ${member.persona ?? "(required)"}` : thinking,
			});
		});
		if (lineup.length < PANEL_MAX_MEMBERS) items.push({ id: "add", label: "+ Add member" });
		items.push({
			id: "run",
			label: phase() === "idle" ? "Run panel" : "Running…",
			detail: validationIssues()[0] ?? `${lineup.length} members · ${taskMode} · not saved`,
		});
		if (phase() === "idle") items.push({ id: "close", label: "Close" });
		return items;
	});
	const currentChoices = (): readonly Choice[] => {
		const active = screen();
		return active.kind === "lineup" ? lineupChoices() : active.kind === "choices" ? active.choices : [];
	};
	const highlight = (id: string): void => {
		selected.set(id);
		previewScroll.set(0);
	};
	const showLineup = (id = "strategy"): void =>
		batch(() => {
			highlight(id);
			screen.set({ kind: "lineup" });
		});
	const showChoices = (options: Omit<Extract<Screen, { kind: "choices" }>, "kind">, current?: string): void =>
		batch(() => {
			highlight(options.choices.find(choice => choice.id === current)?.id ?? options.choices[0]?.id ?? "");
			screen.set({ kind: "choices", ...options });
		});
	const showModel = (onPick: (item: ModelBrowserItem) => void, onBack: () => void, current?: string): void => {
		let models: readonly Model[];
		if (deps.scopedModels?.length) models = deps.scopedModels.map(scoped => scoped.model);
		else {
			try {
				models = deps.modelRegistry.getAvailable();
			} catch {
				models = [];
			}
		}
		const source = createModelBrowserSource(deps.settings);
		const mruOrder = source.mruOrder;
		const items = buildBrowserItems(models);
		sortModelItems(items, { mruOrder });
		const browser = new ModelBrowserState(source);
		browser.setMruOrder(mruOrder);
		browser.setPerfStats(source.modelPerf);
		browser.setItems(items);
		if (current !== undefined) browser.selectSelector(current);
		browser.onActivate = onPick;
		browser.onCancel = onBack;
		screen.set({ kind: "model", browser });
	};

	function showThinking(
		member: DraftMember,
		pick: (thinking: ConfiguredThinkingLevel | undefined) => void,
		back: () => void,
	): void {
		const efforts = getSupportedEfforts(member.model);
		if (efforts.length === 0) {
			pick(undefined);
			return;
		}
		showChoices(
			{
				choices: [
					{ id: "default", label: "(model default thinking)" },
					...efforts.map(effort => ({ id: effort, label: effort })),
				],
				hint: `Thinking effort for ${member.selector}`,
				pick: id => pick(efforts.find(effort => effort === id)),
				back,
			},
			member.thinking,
		);
	}

	function showPersona(index: number, pick: (id: string) => void, back: () => void, current?: string): void {
		if (personaChoices.length === 0) {
			callbacks.notify(`Panel lineup: no personas support ${taskMode} mode`);
			back();
			return;
		}
		showChoices(
			{
				choices: personaChoices.map(([id, persona]) => ({
					id,
					label: id === current ? `${id} ✓` : id,
					detail: `${persona.label} · ${persona.tools === "none" ? "no tools" : "workspace read"}`,
				})),
				hint: `Persona for member ${index + 1} (${taskMode})`,
				pick,
				back,
			},
			current,
		);
	}

	function showMember(index: number): void {
		const member = members()[index];
		if (!member) {
			showLineup();
			return;
		}
		const back = () => showMember(index);
		const update = (next: DraftMember): void =>
			batch(() => {
				members.set(members().with(index, next));
				back();
			});
		const choices: Choice[] = [{ id: "model", label: "Model", detail: member.selector }];
		if (getSupportedEfforts(member.model).length > 0)
			choices.push({ id: "thinking", label: "Thinking", detail: member.thinking ?? "(model default)" });
		if (strategy() === "personas") {
			const persona = member.persona === undefined ? undefined : lookupPersona(member.persona);
			choices.push({
				id: "persona",
				label: "Persona",
				detail: member.persona === undefined ? "(required)" : `${member.persona} · ${persona?.label ?? "unknown"}`,
			});
		}
		choices.push({ id: "remove", label: "Remove this member" }, { id: "back", label: "Back" });
		const close = () => showLineup(`member:${index}`);
		const editModel = () =>
			showModel(
				item => {
					const next = { ...member, selector: item.selector, model: item.model };
					showThinking(next, thinking => update({ ...next, thinking }), editModel);
				},
				back,
				member.selector,
			);
		showChoices({
			choices,
			hint: `Member ${index + 1} · Enter / click edit field`,
			back: close,
			pick: id => {
				switch (id) {
					case "model":
						editModel();
						break;
					case "thinking":
						showThinking(member, thinking => update({ ...member, thinking }), back);
						break;
					case "persona":
						showPersona(index, persona => update({ ...member, persona }), back, member.persona);
						break;
					case "remove":
						batch(() => {
							members.set(members().toSpliced(index, 1));
							showLineup();
						});
						break;
					case "back":
						close();
						break;
				}
			},
		});
	}

	function addMember(): void {
		const index = members().length;
		if (index >= PANEL_MAX_MEMBERS) {
			callbacks.notify(`Panel lineup: at most ${PANEL_MAX_MEMBERS} members`);
			return;
		}
		const append = (member: DraftMember): void =>
			batch(() => {
				members.set([...members(), member]);
				showLineup(`member:${index}`);
			});
		showModel(
			item => {
				const chooseThinking = (current?: ConfiguredThinkingLevel): void => {
					const member = { selector: item.selector, model: item.model, thinking: current };
					showThinking(
						member,
						thinking => {
							const draft = { ...member, thinking };
							if (strategy() !== "personas") append(draft);
							else if (personaChoices.length === 0) {
								append(draft);
								callbacks.notify(
									`Panel lineup: no personas support ${taskMode} mode; member ${index + 1} needs one before running`,
								);
							} else {
								const back =
									getSupportedEfforts(item.model).length === 0 ? addMember : () => chooseThinking(thinking);
								showPersona(index, persona => append({ ...draft, persona }), back);
							}
						},
						addMember,
					);
				};
				chooseThinking();
			},
			() => showLineup("add"),
		);
	}

	async function run(): Promise<void> {
		if (phase() !== "idle") return;
		const issue = validationIssues()[0];
		if (issue) {
			callbacks.notify(`Panel lineup: ${issue}`);
			return;
		}
		const mode = strategy();
		const lineup: PanelMember[] = members().map(member =>
			Object.freeze({
				model: member.selector,
				...(member.thinking === undefined ? {} : { thinking: member.thinking }),
				...(mode === "personas" && member.persona !== undefined ? { persona: member.persona } : {}),
			}),
		);
		batch(() => {
			highlight("run");
			phase.set("running");
		});
		try {
			await callbacks.onSubmit(Object.freeze({ strategy: mode, members: Object.freeze(lineup) }));
		} catch (error) {
			callbacks.notify(`Panel run failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			phase.set("idle");
		}
	}

	async function abort(): Promise<void> {
		if (phase() !== "running") return;
		phase.set("cancelling");
		try {
			await callbacks.onAbort();
		} catch (error) {
			if (phase() === "cancelling") phase.set("running");
			callbacks.notify(`Panel cancel failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	function cancel(): void {
		const active = screen();
		if (active.kind === "model") active.browser.handleCancel();
		else if (active.kind === "choices") active.back();
		else if (phase() !== "idle") void abort();
		else callbacks.onClose();
	}

	function pick(id: string): void {
		if (phase() !== "idle" || !currentChoices().some(choice => choice.id === id)) return;
		batch(() => {
			highlight(id);
			const active = screen();
			if (active.kind === "choices") active.pick(id);
			else if (id === "strategy") strategy.set(otherStrategy());
			else if (id === "add") addMember();
			else if (id === "run") void run();
			else if (id === "close") callbacks.onClose();
			else if (id.startsWith("member:")) showMember(Number(id.slice(7)));
		});
	}

	function move(key: string): void {
		if (phase() !== "idle") return;
		const choices = currentChoices();
		if (choices.length === 0) return;
		const index = choices.findIndex(choice => choice.id === selected());
		const last = choices.length - 1;
		let next: number;
		if (key === "home" || key === "pageUp") next = 0;
		else if (key === "end" || key === "pageDown") next = last;
		else if (key === "up") next = index <= 0 ? last : index - 1;
		else next = index === last ? 0 : index + 1;
		batch(() => highlight(choices[next]!.id));
	}

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		const active = screen();
		if (active.kind === "model") return active.browser.handleKey(key);
		if (matchesSelectCancel(key)) cancel();
		else {
			const action = selectKeyId(key);
			switch (action) {
				case "enter":
					pick(selected());
					break;
				case "up":
				case "down":
				case "home":
				case "end":
				case "pageUp":
				case "pageDown":
					move(action);
					break;
				default:
					return false;
			}
		}
		return true;
	};

	function preview(): JSXNode {
		const id = selected();
		const lineup = members();
		const mode = strategy();
		if (id.startsWith("member:")) {
			const index = Number(id.slice(7));
			const member = lineup[index];
			if (!member) return null;
			const family = panelModelFamily(member.model);
			const efforts = getSupportedEfforts(member.model);
			const lines = [
				previewLine(`Member ${index + 1}`, "strong"),
				<spacer size="sm" />,
				previewLine(`Model: ${member.selector}`),
				previewLine(`Family: ${family || "(unknown)"}`, family ? undefined : "warning"),
				previewLine(
					`Thinking: ${member.thinking ?? "model default"}${efforts.length === 0 ? " (no effort control)" : ""}`,
				),
			];
			if (mode === "personas") {
				const persona = member.persona === undefined ? undefined : lookupPersona(member.persona);
				if (persona) {
					lines.push(
						previewLine(
							`Persona: ${member.persona} · ${persona.label} · ${persona.tools === "none" ? "no tools" : "workspace read"}`,
						),
						<spacer size="sm" />,
						previewLine("Instructions:", "dim"),
						previewLine(persona.instructions),
					);
				} else {
					lines.push(
						previewLine(
							member.persona ? `Persona: ${member.persona} (unknown persona)` : "Persona: (required)",
							"warning",
						),
					);
				}
			} else if (family) {
				const clash = lineup.findIndex((other, i) => index !== i && panelModelFamily(other.model) === family);
				if (clash >= 0)
					lines.push(
						previewLine(
							`Shares the "${family}" model family with member ${clash + 1}; independent panels need distinct families.`,
							"warning",
						),
					);
			}
			return lines;
		}
		if (id === "strategy") {
			const count = personaChoices.length;
			return [
				previewLine(`Strategy: ${mode}`, "strong"),
				<spacer size="sm" />,
				previewLine("independent: members answer in isolation and must resolve to distinct model families."),
				previewLine("personas: every member takes a read-only persona perspective; model families may repeat."),
				previewLine(`${count} persona${count === 1 ? " supports" : "s support"} ${taskMode} mode.`, "dim"),
			];
		}
		if (id === "run") {
			const status = phase();
			const issues = validationIssues();
			return [
				previewLine("Run one-off panel", "strong"),
				<spacer size="sm" />,
				previewLine(`Task mode: ${taskMode}`),
				previewLine(`Strategy: ${mode}`),
				previewLine(`Members: ${lineup.length}/${PANEL_MAX_MEMBERS}`),
				...lineup.map((member, index) => {
					const parts = [member.selector];
					if (member.thinking !== undefined) parts.push(member.thinking);
					if (mode === "personas") parts.push(member.persona ?? "(persona required)");
					return previewLine(`  ${index + 1}. ${parts.join(" · ")}`);
				}),
				<spacer size="sm" />,
				previewLine("Request:", "dim"),
				<text text={request || "(empty request)"} wrap="word" lines={PREVIEW_REQUEST_LINES} />,
				<spacer size="sm" />,
				...(status !== "idle"
					? [previewLine(status === "cancelling" ? "Cancelling panel…" : "Dispatching panel…", "accent")]
					: issues.length === 0
						? [previewLine("Ready. Runs once; nothing is saved.", "success")]
						: [
								previewLine("Not ready:", "warning"),
								...issues.map(issue => previewLine(`- ${issue}`, "warning")),
							]),
			];
		}
		if (id === "add") {
			return previewLine(
				`Add a member: pick its model, then an explicit thinking effort${mode === "personas" ? ", then a persona" : ""}. Members run in row order, at most ${PANEL_MAX_MEMBERS}.`,
				"muted",
			);
		}
		return previewLine("Close the builder and discard this one-off lineup. Nothing is written to settings.", "muted");
	}

	const list = (): JSXNode => (
		<list key="choices" selected={selected} onSelect={pick} onActivate={pick}>
			{() =>
				currentChoices().map(item => (
					<item key={item.id} label={sanitizeText(item.label)} detail={item.detail && sanitizeText(item.detail)} />
				))
			}
		</list>
	);
	const hint = (): string => {
		const active = screen();
		if (active.kind === "model") return "Type to search · Enter / click twice picks";
		if (active.kind === "choices") return active.hint;
		if (phase() === "cancelling") return "Cancelling panel · controls locked until it settles";
		if (phase() === "running") return "Panel running · controls locked";
		return "↑↓ move · Enter / click select · scroll preview on the right";
	};

	return (
		<col
			role={ROLE}
			term={() => ({ previewScroll: previewScroll() })}
			onKey={onKey}
			onAction={(act, event) => {
				if (act === "cancel") cancel();
				else if (act === "up" || act === "down") move(act);
				else if (act === "preview-up" || act === "preview-down") {
					const max = Number(event.value);
					if (Number.isFinite(max)) {
						const step = act === "preview-up" ? -1 : 1;
						previewScroll.set(Math.max(0, Math.min(max, Math.min(max, previewScroll()) + step)));
					}
				}
			}}
		>
			<text
				key="title"
				text={() => `Panel lineup · one-off · ${taskMode}${phase() === "idle" ? "" : ` · ${phase()}…`}`}
				truncate="end"
			/>
			{() => {
				const active = screen();
				if (active.kind === "model") return <ModelBrowser browser={active.browser} />;
				if (active.kind === "choices") return list();
				return (
					<row key="lineup" gap="md">
						{list()}
						<col key="preview" grow={1}>
							{preview}
						</col>
					</row>
				);
			}}
			<row key="footer" gap="md" justify="between">
				<text text={() => sanitizeText(hint())} truncate="end" />
				<col shrink={0}>
					{() => {
						if (phase() === "cancelling") return null;
						const label = phase() === "running" ? "Cancel panel" : screen().kind === "lineup" ? "Close" : "Back";
						const keys = cancelKbd();
						return nativeRendering() ? (
							<ActionButton id="cancel" label={label} keys={keys} />
						) : (
							<button text={label} keys={keys} actions={{ click: "cancel" }} />
						);
					}}
				</col>
			</row>
		</col>
	);
}

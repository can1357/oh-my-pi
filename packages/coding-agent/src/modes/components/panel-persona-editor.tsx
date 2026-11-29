/** @jsxImportSource @oh-my-pi/pi-tui */
import {
	type Accessor,
	computed,
	type JSXNode,
	read,
	type Reactive,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { defineRolePainter, EMPTY_BLOCK, type Hit } from "@oh-my-pi/pi-tui/term/paint";
import {
	boxBottom,
	boxRow,
	boxRule,
	boxTop,
	definePickerLook,
	paintPickerFooter,
	paintPickerList,
	paintPickerSheet,
	type PickerTerm,
} from "@oh-my-pi/pi-tui/term/painters/picker";
import { defineRoleWidget } from "@oh-my-pi/pi-tui/term/widgets";
import { normalizeLineEndings, singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { padTo, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { matchesSelectCancel } from "../../config/keybindings/matchers";
import { BUILTIN_PANEL_PERSONAS, parsePanelPersona } from "../../panel/config";
import { PANEL_PERSONA_TOOLS, PANEL_TASK_MODES, type PanelPersonaTools, type PanelTaskMode } from "../../panel/types";
import { actionKbd, cancelKbd, confirmKbd } from "../../ui/keys/hints";
import { ActionButton, applyEdit, type LineValue } from "../../ui/overlays/panels/common";
import { HookEditor } from "../../ui/overlays/panels/hook-dialogs";
import { closeAction, pickerAction } from "../../ui/overlays/pickers/select-sheet";

/** Host callbacks: the editor never reads or writes settings itself. */
export interface PanelPersonaEditorCallbacks {
	/**
	 * Persist the assembled personas record: quarantined raw entries unchanged
	 * plus every editable entry re-validated by the shared config parser.
	 */
	save: (next: Record<string, unknown>) => void;
	/** Tear down the overlay and restore the editor. */
	close: () => void;
	/** Surface a transient status/warning line to the user. */
	notify: (message: string) => void;
}

/** An entry whose loaded (or created) shape passed {@link parsePanelPersona}. */
interface ValidPersonaEntry {
	readonly kind: "valid";
	id: string;
	label: string;
	/** Canonical {@link PANEL_TASK_MODES} order after any edit; loaded order kept until then. */
	modes: PanelTaskMode[];
	instructions: string;
	tools: PanelPersonaTools;
}

/** A loaded entry the shared parser rejected: visible, deletable, saved back unchanged. */
interface InvalidPersonaEntry {
	readonly kind: "invalid";
	readonly id: string;
	readonly raw: unknown;
	/** The full parse failure, `panel.personas.<id>` path included. */
	readonly error: string;
}

type PersonaEntry = ValidPersonaEntry | InvalidPersonaEntry;

type Screen =
	| { kind: "list" }
	| { kind: "id"; index: number | null }
	| { kind: "detail" | "label" | "modes" | "tools" | "instructions"; index: number };

/**
 * Ids the config loader rejects at the container level (`requireRecord`
 * refuses unsafe own keys), so the value-scoped shared parser never sees
 * them. The editor quarantines such entries and refuses to mint new ones.
 */
const UNSAFE_PERSONA_IDS: readonly string[] = ["__proto__", "constructor", "prototype"];

const MODE_DESCRIPTION: Record<PanelTaskMode, string> = {
	answer: "available to answer panels",
	plan: "available to plan panels",
};

const TOOLS_DESCRIPTION: Record<PanelPersonaTools, string> = {
	none: "no tools; reasoning only",
	"workspace-read": "read-only workspace access",
};

/** First line of `text`, clipped for a description column. */
function previewLine(text: string): string {
	return truncate(stripControl(text.trim().split("\n", 1)[0] ?? ""), 60) || "(required)";
}

/**
 * Define `id` as a plain own data property. Quarantined ids may be unsafe
 * names (`__proto__` et al.); plain assignment would walk the prototype
 * setter instead of creating an own key.
 */
function defineEntry(target: Record<string, unknown>, id: string, value: unknown): void {
	Object.defineProperty(target, id, { value, enumerable: true, writable: true, configurable: true });
}

/** Drop the `panel.personas.<id>` prefix for narrow description columns. */
function stripPathPrefix(error: string, id: string): string {
	const prefix = `panel.personas.${id}`;
	return error.startsWith(prefix) ? error.slice(prefix.length).replace(/^[.:]\s*/, "") : error;
}

/** Split the raw record into editable and quarantined rows, preserving key order. */
function loadEntries(personasRaw: unknown): PersonaEntry[] {
	const entries: PersonaEntry[] = [];
	if (!personasRaw || typeof personasRaw !== "object" || Array.isArray(personasRaw)) return entries;
	for (const [id, value] of Object.entries(personasRaw)) {
		if (UNSAFE_PERSONA_IDS.includes(id)) {
			entries.push({ kind: "invalid", id, raw: value, error: `panel.personas.${id}: unsafe key name` });
			continue;
		}
		try {
			const persona = parsePanelPersona(value, `panel.personas.${id}`);
			entries.push({
				kind: "valid",
				id,
				label: persona.label,
				modes: [...persona.modes],
				instructions: persona.instructions,
				tools: persona.tools,
			});
		} catch (err) {
			entries.push({ kind: "invalid", id, raw: value, error: err instanceof Error ? err.message : String(err) });
		}
	}
	return entries;
}

const SCREEN_ROLE = "omp.panel.personas";
const PREVIEW_ROLE = `${SCREEN_ROLE}.preview`;
const PICK = "pick:";

type PreviewTerm = {
	readonly offset: Signal<number>;
	max: number;
};

/** The selector's fullscreen layer gives its height to the active screen. */
defineRolePainter("col", SCREEN_ROLE, (node, cx) => {
	const child = node.children()[0];
	return child ? cx.paint(child, cx.width, cx.height) : EMPTY_BLOCK;
});

/** Use the picker rows for both views. The roster places its preview beside them. */
definePickerLook(SCREEN_ROLE, (node, cx) => {
	const preview = node.children()[0];
	const props = node.props() as { title?: string };
	const previewProps = preview?.props() as { term?: PreviewTerm } | undefined;
	const scroll = previewProps?.term;
	const pickHit = (hit: Hit): Hit =>
		hit.item === undefined ? hit : { ...hit, act: `${PICK}${hit.item}`, item: undefined };
	if (!preview || !scroll) {
		const block = paintPickerSheet(node, cx);
		return { ...block, hits: block.hits?.map(pickHit) };
	}
	if (cx.width < 4) return EMPTY_BLOCK;

	const { theme, width } = cx;
	const inner = width - 4;
	const gap = 3;
	const split = inner >= 52;
	const left = split ? Math.min(42, Math.max(24, Math.floor(inner / 3))) : inner;
	const right = split ? inner - left - gap : inner;
	const list = paintPickerList(node, theme, left);
	const footer = paintPickerFooter(node, theme, inner);
	const bodyRows = Math.max(1, (cx.height ?? 24) - footer.length - 3);
	const previewRows = split ? bodyRows : Math.max(0, bodyRows - list.rows.length - 1);
	const body = cx.paint(preview, right).rows;
	scroll.max = Math.max(0, body.length - previewRows);
	const offset = Math.min(scroll.offset(), scroll.max);
	const window = body.slice(offset, offset + previewRows);
	const rows = [boxTop(theme, width, props.title)];
	if (split) {
		const bar = theme.fg("border", ` ${theme.symbols.box.vertical} `);
		for (let i = 0; i < bodyRows; i++)
			rows.push(boxRow(theme, width, `${padTo(list.rows[i] ?? "", left)}${bar}${window[i] ?? ""}`));
	} else {
		for (const row of list.rows.slice(0, bodyRows)) rows.push(boxRow(theme, width, row));
		if (previewRows > 0) rows.push(boxRow(theme, width, ""));
		for (const row of window) rows.push(boxRow(theme, width, row));
	}
	rows.push(boxRule(theme, width), ...footer.map(row => boxRow(theme, width, row)), boxBottom(theme, width));

	const hits = list.hits.filter(hit => hit.row < bodyRows).map(hit => pickHit({ ...hit, row: hit.row + 1, col: 2 }));
	if (previewRows > 0) {
		hits.push({
			node: preview,
			row: split ? 1 : list.rows.length + 2,
			col: split ? left + gap + 2 : 2,
			width: right,
			height: previewRows,
		});
	}
	return { rows, hits };
});

defineRoleWidget("col", PREVIEW_ROLE, {
	mouse(node, mouse) {
		if (mouse.action !== "press" || (mouse.button !== "wheel-up" && mouse.button !== "wheel-down")) return false;
		const { term: scroll } = node.props() as { term?: PreviewTerm };
		if (!scroll) return false;
		const step = mouse.button === "wheel-up" ? -1 : 1;
		const offset = Math.min(scroll.max, scroll.offset.peek());
		scroll.offset.set(Math.max(0, Math.min(scroll.max, offset + step)));
		return true;
	},
});

function PersonaPicker(props: {
	title: Accessor<string>;
	items: Reactive<readonly TspPickerItem[]>;
	initial?: string;
	subtitle?: string;
	preview?: (id: string | null) => JSXNode;
	onPick(id: string): void;
	onBack(): void;
}): JSXNode {
	const items = computed(() => read(props.items));
	const selected = signal(props.initial ?? untrack(items)[0]?.id ?? null);
	const scroll: PreviewTerm = { offset: signal(0), max: 0 };
	const actions = [
		pickerAction("confirm", "Select", confirmKbd(), { primary: true }),
		closeAction(props.preview ? "Close" : "Back"),
	];
	const term: PickerTerm = {
		look: SCREEN_ROLE,
		layout: props.preview ? "inline" : "column",
		labelWidth: 24,
		head: props.subtitle ? [props.subtitle] : undefined,
		hint: props.preview ? "↑↓ move · Enter / click select · wheel scrolls preview · Esc close" : undefined,
	};
	const highlight = (id: string) => {
		if (!items().some(item => item.id === id)) return false;
		if (selected.peek() !== id) {
			selected.set(id);
			scroll.offset.set(0);
		}
		return true;
	};
	const activate = (id: string) => {
		if (highlight(id)) props.onPick(id);
	};
	return (
		<picker
			key="picker"
			title={props.title}
			subtitle={props.subtitle}
			size="screen"
			query={null}
			preview={props.preview ? "side" : "none"}
			items={items}
			selected={selected}
			actions={actions}
			term={term}
			onSelect={highlight}
			onActivate={activate}
			onAction={act => {
				if (act.startsWith(PICK)) activate(act.slice(PICK.length));
				else if (act === "close" || act === "cancel") props.onBack();
				else if (act === "confirm") {
					const id = selected.peek();
					if (id !== null) activate(id);
				}
			}}
		>
			{props.preview && (
				<col role={PREVIEW_ROLE} term={scroll}>
					{() => props.preview?.(selected())}
				</col>
			)}
		</picker>
	);
}

function PersonaField(props: {
	title: string;
	initial: string;
	onSubmit(value: string): void;
	onBack(): void;
}): JSXNode {
	const line = signal<LineValue>({ text: props.initial, cursor: props.initial.length });
	const submit = () => props.onSubmit(line.peek().text);
	return (
		<col
			gap="sm"
			onKey={key => {
				if (key.kind === "release") return false;
				if (getKeybindings().matches(key, "tui.input.submit")) submit();
				else if (matchesSelectCancel(key)) props.onBack();
				else return false;
				return true;
			}}
			onAction={act => {
				if (act === "submit") submit();
				else if (act === "close") props.onBack();
			}}
		>
			<text spans={[{ s: "strong", t: props.title }]} />
			<input
				text={() => line().text}
				cursor={() => line().cursor}
				prompt="> "
				sendable={false}
				onEdit={edit => {
					const next = applyEdit(line.peek(), edit);
					if (next) line.set(next);
				}}
			/>
			<row role="omp.actions" gap="sm">
				<ActionButton id="submit" label="Apply" keys={actionKbd("tui.input.submit", "enter")} />
				<ActionButton id="close" label="Back" keys={cancelKbd()} />
			</row>
		</col>
	);
}

function display(text: string): string {
	return stripControl(normalizeLineEndings(text));
}

function entryPreview(entry: PersonaEntry): JSXNode {
	if (entry.kind === "valid") {
		return (
			<col gap="sm">
				<text spans={[{ s: "strong", t: display(entry.label) }]} wrap="word" />
				<text spans={[{ s: "dim", t: `id: ${display(entry.id) || "(empty)"}` }]} wrap="word" />
				{Object.hasOwn(BUILTIN_PANEL_PERSONAS, entry.id) && (
					<text spans={[{ s: "warning", t: "Overrides the built-in persona with this id." }]} wrap="word" />
				)}
				<text text={`Modes: ${entry.modes.join(", ")}\nTools: ${entry.tools}`} />
				<text spans={[{ s: "dim", t: "Instructions:" }]} />
				{entry.instructions.trim() ? (
					<text text={display(entry.instructions)} wrap="word" />
				) : (
					<text spans={[{ s: "error", t: "(required; save fails until set)" }]} />
				)}
			</col>
		);
	}
	let rawText: string;
	try {
		rawText = JSON.stringify(entry.raw, null, 2) ?? String(entry.raw);
	} catch {
		rawText = String(entry.raw);
	}
	return (
		<col gap="sm">
			<text spans={[{ s: "strong", t: display(entry.id) || "(empty)" }]} />
			<text spans={[{ s: "error", t: "Invalid persona (quarantined)" }]} />
			<text spans={[{ s: "error", t: display(entry.error) }]} wrap="word" />
			<text spans={[{ s: "dim", t: "Raw value (saved back unchanged until deleted):" }]} wrap="word" />
			<text text={display(rawText)} wrap="word" />
			<text text="Fix this entry in the settings file or delete it here." wrap="word" />
		</col>
	);
}

/** Keep edits in memory until explicit Save. Quarantined entries round-trip unchanged. */
export function PanelPersonaEditor({
	personas,
	callbacks,
}: {
	personas: unknown;
	callbacks: PanelPersonaEditorCallbacks;
}): JSXNode {
	const entries = loadEntries(personas);
	const screen = signal<Screen>({ kind: "list" });
	const dirty = signal(false);
	let confirmDiscard = false;
	const title = () => `Panel personas${dirty() ? "  ● unsaved" : ""}`;
	const showList = () => screen.set({ kind: "list" });
	const showDetail = (index: number) => screen.set({ kind: "detail", index });
	const markDirty = () => {
		confirmDiscard = false;
		dirty.set(true);
	};
	const remove = (index: number) => {
		entries.splice(index, 1);
		markDirty();
		showList();
	};
	const close = () => {
		if (dirty.peek() && !confirmDiscard) {
			confirmDiscard = true;
			callbacks.notify("Unsaved persona edits: pick Save personas to keep them, or Close again to discard.");
			return;
		}
		callbacks.close();
	};
	const save = () => {
		const next: Record<string, unknown> = {};
		for (const [index, entry] of entries.entries()) {
			if (entry.kind === "invalid") {
				defineEntry(next, entry.id, entry.raw);
				continue;
			}
			const shape = {
				label: entry.label,
				modes: [...entry.modes],
				instructions: entry.instructions,
				tools: entry.tools,
			};
			try {
				parsePanelPersona(shape, `panel.personas.${entry.id}`);
			} catch (err) {
				callbacks.notify(err instanceof Error ? err.message : String(err));
				showDetail(index);
				return;
			}
			defineEntry(next, entry.id, shape);
		}
		try {
			callbacks.save(next);
		} catch (err) {
			callbacks.notify(`Panel personas: ${err instanceof Error ? err.message : String(err)}`);
			return;
		}
		dirty.set(false);
		confirmDiscard = false;
		callbacks.notify("Panel personas saved.");
		showList();
	};
	const submitId = (value: string, index: number | null) => {
		const id = value.trim();
		if (!id) {
			callbacks.notify("Persona id must be a non-empty string.");
			return;
		}
		if (UNSAFE_PERSONA_IDS.includes(id)) {
			callbacks.notify(`Persona id "${id}" is a reserved key name.`);
			return;
		}
		if (entries.some((entry, otherIndex) => entry.id === id && otherIndex !== index)) {
			callbacks.notify(`Persona id "${id}" already exists.`);
			return;
		}
		if (index === null) {
			entries.push({
				kind: "valid",
				id,
				label: id,
				modes: [...PANEL_TASK_MODES],
				instructions: "",
				tools: "workspace-read",
			});
			markDirty();
			showDetail(entries.length - 1);
			return;
		}
		const entry = entries[index];
		if (entry?.kind === "valid" && id !== entry.id) {
			entry.id = id;
			markDirty();
		}
		showDetail(index);
	};
	const roster = (): JSXNode => {
		const invalidCount = entries.filter(entry => entry.kind === "invalid").length;
		const items: TspPickerItem[] = entries.map((entry, index) => {
			const status = currentTheme().symbols.symbol(entry.kind === "valid" ? "status.enabled" : "status.warning");
			const label = `${status} ${singleLine(display(entry.id)) || "(empty)"}`;
			if (entry.kind === "invalid") {
				return {
					id: `persona:${index}`,
					label,
					detail: `invalid: ${singleLine(display(stripPathPrefix(entry.error, entry.id)))}`,
				};
			}
			const summary = [singleLine(display(entry.label)), entry.modes.join("/"), entry.tools];
			if (!entry.instructions.trim()) summary.push("needs instructions");
			if (Object.hasOwn(BUILTIN_PANEL_PERSONAS, entry.id)) summary.push("overrides built-in");
			return { id: `persona:${index}`, label, detail: summary.join(" · ") };
		});
		items.push(
			{ id: "add", label: "+ Add persona" },
			{ id: "save", label: "Save personas" },
			{ id: "close", label: "Close" },
		);
		return (
			<PersonaPicker
				title={title}
				items={items}
				onBack={close}
				onPick={id => {
					if (id === "add") screen.set({ kind: "id", index: null });
					else if (id === "save") save();
					else if (id === "close") close();
					else showDetail(Number(id.slice("persona:".length)));
				}}
				preview={id => {
					const entry = id?.startsWith("persona:") ? entries[Number(id.slice("persona:".length))] : undefined;
					if (entry) return entryPreview(entry);
					let help: string;
					if (id === "add") {
						help =
							"Create a custom persona, then edit its fields. " +
							`Built-in personas (${Object.keys(BUILTIN_PANEL_PERSONAS).join(", ")}) are always available. ` +
							"A custom persona with the same id overrides the built-in.";
					} else if (id === "save") {
						help =
							"Validate and save all editable personas. " +
							(invalidCount > 0
								? `Keep ${invalidCount} quarantined ${invalidCount === 1 ? "entry" : "entries"} unchanged. `
								: "") +
							"Until then, edits stay in memory.";
					} else {
						help = dirty()
							? "Close and discard unsaved changes. To keep your edits, select Save personas first."
							: "Close the editor.";
					}
					return <text spans={[{ s: "muted", t: help }]} wrap="word" />;
				}}
			/>
		);
	};

	return (
		<col term={{ role: SCREEN_ROLE }}>
			{() => {
				const view = screen();
				if (view.kind === "list") return roster();
				const { index } = view;
				if (view.kind === "id") {
					return (
						<PersonaField
							title={index === null ? "Type a new persona id" : "Rename persona id"}
							initial={index === null ? "" : (entries[index]?.id ?? "")}
							onSubmit={value => submitId(value, index)}
							onBack={() => (index === null ? showList() : showDetail(index))}
						/>
					);
				}
				const entry = entries[view.index]!;
				if (entry.kind === "invalid") {
					return (
						<PersonaPicker
							title={title}
							subtitle={display(entry.error)}
							items={[
								{
									id: "delete",
									label: "Delete this persona",
									detail: "remove the invalid entry from the record",
								},
								{ id: "back", label: "Keep quarantined", detail: "saved back unchanged" },
							]}
							onPick={id => (id === "delete" ? remove(view.index) : showList())}
							onBack={showList}
						/>
					);
				}
				const back = () => showDetail(view.index);
				switch (view.kind) {
					case "detail":
						return (
							<PersonaPicker
								title={title}
								subtitle={`Editing "${singleLine(display(entry.id))}"`}
								items={[
									{ id: "id", label: "ID", detail: singleLine(display(entry.id)) || "(empty)" },
									{ id: "label", label: "Label", detail: singleLine(display(entry.label)) },
									{ id: "modes", label: "Modes", detail: entry.modes.join(", ") },
									{ id: "instructions", label: "Instructions", detail: previewLine(entry.instructions) },
									{ id: "tools", label: "Tools", detail: entry.tools },
									{ id: "delete", label: "Delete this persona" },
									{ id: "back", label: "Back" },
								]}
								onPick={id => {
									if (id === "delete") remove(view.index);
									else if (id === "back") showList();
									else if (
										id === "id" ||
										id === "label" ||
										id === "modes" ||
										id === "instructions" ||
										id === "tools"
									) {
										screen.set({ kind: id, index: view.index });
									}
								}}
								onBack={showList}
							/>
						);
					case "label":
						return (
							<PersonaField
								title="Type a label"
								initial={entry.label}
								onBack={back}
								onSubmit={value => {
									const label = value.trim();
									if (!label) {
										callbacks.notify("Label must be a non-empty string.");
										return;
									}
									if (label !== entry.label) {
										entry.label = label;
										markDirty();
									}
									back();
								}}
							/>
						);
					case "modes": {
						const modes = signal<readonly PanelTaskMode[]>(entry.modes);
						return (
							<PersonaPicker
								title={title}
								subtitle="Enter / click toggle · Done apply · Esc discard"
								items={() => [
									...PANEL_TASK_MODES.map(mode => ({
										id: mode,
										label: `${modes().includes(mode) ? "[x]" : "[ ]"} ${mode}`,
										detail: MODE_DESCRIPTION[mode],
									})),
									{ id: "done", label: "Done" },
								]}
								onBack={back}
								onPick={id => {
									const selected = modes.peek();
									if (id !== "done") {
										modes.set(PANEL_TASK_MODES.filter(mode => (mode === id) !== selected.includes(mode)));
										return;
									}
									if (selected.length === 0) {
										callbacks.notify("Personas must support at least one task mode.");
										return;
									}
									const next = PANEL_TASK_MODES.filter(mode => selected.includes(mode));
									if (next.join() !== entry.modes.join()) {
										entry.modes = next;
										markDirty();
									}
									back();
								}}
							/>
						);
					}
					case "tools":
						return (
							<PersonaPicker
								title={title}
								initial={entry.tools}
								items={PANEL_PERSONA_TOOLS.map(tools => ({
									id: tools,
									label: `${entry.tools === tools ? "(•)" : "( )"} ${tools}`,
									detail: TOOLS_DESCRIPTION[tools],
								}))}
								onBack={back}
								onPick={id => {
									const tools = PANEL_PERSONA_TOOLS.find(tools => tools === id);
									if (tools && tools !== entry.tools) {
										entry.tools = tools;
										markDirty();
									}
									back();
								}}
							/>
						);
					case "instructions":
						return (
							<HookEditor
								title={`Instructions: ${singleLine(display(entry.id))}`}
								prefill={entry.instructions}
								onCancel={back}
								onSubmit={value => {
									const text = value.trim() ? value : "";
									if (text !== entry.instructions) {
										entry.instructions = text;
										markDirty();
									}
									if (!text) callbacks.notify("Instructions are required; save fails until they are set.");
									back();
								}}
							/>
						);
				}
			}}
		</col>
	);
}

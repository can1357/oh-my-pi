/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * How to keep a credential the user pasted, asked in one card: a borderless name field first (its
 * placeholder, `ephemeral`, in italics) — Enter on it blank protects the value for this session, a
 * typed name saves it as `@s:<name>` — then "Not a secret". ↑/↓ move between the two, typing goes
 * back to the field, and Esc pastes the value as ordinary text. The heading shows which value it is
 * asking about: its first and last characters around a censored run that stands for the body (noise,
 * never the body itself), then its kind and length.
 *
 * Drawn with the hook selector's card anatomy (`omp.overlay.hook-select`, the field a
 * `omp.hook-select.field` row over the options list) and its terminal look (`omp.hook`), the field
 * as the first option with a caret.
 */
import { batch, type JSXNode, type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isSingleGrapheme } from "@oh-my-pi/pi-utils/graphemes";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { normalizeSecretId } from "../../../secrets/id";
import { actionKey, kbdOf } from "../../keys/hints";
import { bindingGlyph, keyTitle, selectNavGlyphs } from "../../styles/panels/common";
import "../../styles/pickers/hook";
import type { HookLookTerm } from "../../styles/pickers/hook";
import { ActionButton, applyEdit, type LineValue } from "./common";

/** What to do with a pasted secret: protect it (saved as `name` when given, else for this session only), or paste it as text. */
export type SecretPasteAnswer = { readonly kind: "protect"; readonly name?: string } | { readonly kind: "plain" };

/** The pasted value a prompt asks about, as far as it may show: its body stays out. */
export interface SecretPreview {
	/** What the detector took it for ("Credential", "URL password"). */
	readonly kind: string;
	/** Its length in characters. */
	readonly length: number;
	/** Its first and last characters, shown around the censored body. */
	readonly head: string;
	readonly tail: string;
}

/** What the prompt asks about one pasted secret. */
export interface SecretPasteQuestion {
	/** The heading ("Secret detected", "Secret detected (1/2)"). */
	readonly title: string;
	readonly secret: SecretPreview;
	/** Why the typed `name` cannot be saved, shown beside the field (the card stays open); undefined when it can. */
	validate(name: string): string | undefined;
}

export interface SecretPastePromptProps extends SecretPasteQuestion {
	onAnswer(answer: SecretPasteAnswer): void;
}

const PLACEHOLDER = "ephemeral";
const PLAIN_LABEL = "Not a secret";
const PLAIN_DETAIL = "Paste it as ordinary text the model can read";
const FIELD_ICON = "lock";
const PLAIN_ICON = "eye";
/** Most censor glyphs standing for the body, however long it is. */
const CENSOR_MAX = 10;
const NOISE = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** `count` random glyphs for Tern to blur over the body's place. */
function noise(count: number): string {
	let text = "";
	for (let i = 0; i < count; i++) text += NOISE[Math.floor(Math.random() * NOISE.length)];
	return text;
}

export function SecretPastePrompt(props: SecretPastePromptProps): JSXNode {
	const { secret } = props;
	const hidden = Math.min(CENSOR_MAX, Math.max(1, secret.length - [...secret.head].length - [...secret.tail].length));
	const facts = `${secret.kind} · ${secret.length} chars`;
	const line = signal<LineValue>({ text: "", cursor: 0 });
	const refusal = signal<string | undefined>(undefined);
	/** The highlighted row: the name field, or "Not a secret". */
	const row = signal<"field" | "plain">("field");
	const name = (): string => line().text.trim();
	const fieldDetail = (): string => {
		const typed = name();
		if (!typed) return "Session only · type to save";
		const id = normalizeSecretId(typed);
		return id ? `Saves as @s:${id}` : "Letters, digits, . - _";
	};
	/** What Enter does: the primary button's label. */
	const action = (): string => (row() === "plain" ? "Paste as text" : name() ? "Save" : "Protect");
	const confirm = (): void => {
		if (untrack(row) === "plain") return props.onAnswer({ kind: "plain" });
		const typed = untrack(name);
		if (!typed) return props.onAnswer({ kind: "protect" });
		const reason = props.validate(typed);
		if (reason) refusal.set(reason);
		else props.onAnswer({ kind: "protect", name: typed });
	};
	const plain = (): void => props.onAnswer({ kind: "plain" });
	const bindings = getKeybindings();
	const submitKey = bindings.keysFor("tui.input.submit")[0] ?? "enter";

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (matchesSelectCancel(key)) {
			plain();
			return true;
		}
		const nav = selectKeyId(key);
		// A printable key bound to a move still types into the field.
		if ((nav === "up" || nav === "down") && !isSingleGrapheme(key.id)) {
			row.set(nav === "up" ? "field" : "plain");
			return true;
		}
		if (nav === "enter" || bindings.matches(key, "tui.input.submit")) {
			confirm();
			return true;
		}
		// The rest edits the field (its widget).
		return false;
	};

	const glyph = (name: string): string | undefined => currentTheme().symbols.icon(name) || undefined;
	const term = (): HookLookTerm => ({
		look: "omp.hook",
		title: props.title,
		details: [`${secret.head}${"▒".repeat(hidden)}${secret.tail}  ${facts}`],
		outline: false,
		options: [
			{
				label: "",
				description: fieldDetail(),
				disabled: false,
				icon: glyph(FIELD_ICON),
				field: { text: line().text, cursor: line().cursor, placeholder: PLACEHOLDER, error: refusal() },
			},
			{ label: PLAIN_LABEL, description: PLAIN_DETAIL, disabled: false, icon: glyph(PLAIN_ICON) },
		],
		cursor: row() === "field" ? 0 : 1,
		total: 2,
		maxVisible: 6,
		searchable: false,
		query: { text: "", cursor: 0 },
		help: `${selectNavGlyphs()} move  ${bindingGlyph("tui.input.submit", "enter")} ${action().toLowerCase()}${row() === "field" ? `  ${bindingGlyph("tui.select.cancel", "escape")} paste as text` : ""}`,
	});

	return (
		<col
			role="omp.overlay.hook-select"
			term={term}
			onKey={onKey}
			onAction={act => {
				if (act === "confirm") confirm();
			}}
		>
			<col key="head" role="omp.hook-select.head" gap="xs">
				<row key="line" role="omp.secret-paste.line" align="center" gap="md">
					<text key="title" role="omp.hook-select.title" spans={[{ t: props.title }]} />
					<row key="value" role="omp.secret-paste.value" align="center">
						<text key="head" spans={[{ t: secret.head, s: "mono" }]} />
						<text key="censor" role="omp.secret-paste.censor" spans={[{ t: noise(hidden), s: "mono" }]} />
						<text key="tail" spans={[{ t: secret.tail, s: "mono" }]} />
					</row>
					<text key="facts" role="omp.secret-paste.facts" spans={[{ t: facts, s: "muted" }]} />
				</row>
			</col>
			<row
				key="field"
				role="omp.hook-select.field"
				align="center"
				tone={() => (refusal() ? "error" : row() === "field" ? "accent" : undefined)}
			>
				<icon key="icon" name={FIELD_ICON} />
				<input
					key="name"
					placeholder={PLACEHOLDER}
					sendable={false}
					text={() => line().text}
					cursor={() => line().cursor}
					onEdit={edit => {
						const next = applyEdit(untrack(line), edit);
						if (!next) return;
						batch(() => {
							line.set(next);
							row.set("field");
							refusal.set(undefined);
						});
					}}
				/>
				<text
					key="detail"
					role="omp.hook-select.field-detail"
					spans={() => [{ t: refusal() ?? fieldDetail(), s: refusal() ? "error" : "muted" }]}
					truncate="end"
					lines={1}
				/>
			</row>
			<list
				key="list"
				role="omp.hook-select.options"
				selected={() => (row() === "plain" ? "plain" : null)}
				onSelect={plain}
				onActivate={plain}
			>
				<item key="plain" icon={PLAIN_ICON} label={PLAIN_LABEL} detail={[{ t: PLAIN_DETAIL, s: "muted" }]} />
			</list>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<text
					key="help"
					spans={[{ t: `${actionKey("tui.select.cancel")} pastes it as text`, s: "muted" }]}
					truncate="end"
					lines={1}
				/>
				<spacer grow={1} />
				<ActionButton
					id="confirm"
					label={action}
					title={() => `${action()}  ${keyTitle(submitKey)}`}
					tone="accent"
					keys={kbdOf(submitKey)}
				/>
			</row>
		</col>
	);
}

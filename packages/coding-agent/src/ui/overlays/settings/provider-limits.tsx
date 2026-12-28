/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The in-flight request limits editor (`providers.maxInFlightRequests`): a provider list (each with its cap, plus
 * "Clear all limits" once any is set), then a number field for the picked provider. Shown by the settings window as
 * an `omp.prefs.editor` child (no page control fits a per-provider map); its keys are the program's.
 */
import { authPolicyFor, providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { SettingsHost } from "../../../config/settings-defs";
import { editLine, type LineState } from "./line-edit";
import { listKeyId, matchesSelectCancel } from "../../../config/keybindings/matchers";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { bindingGlyph } from "../../styles/panels/common";

const CLEAR_ALL = "__clear_all";
/** Rows the provider list shows before it scrolls. */
const LIST_ROWS = 12;

/** The concurrent-request ceiling `provider`'s plan declares (auth rule `max-in-flight`); a setting can only lower it. */
function planLimit(provider: string): number | undefined {
	return authPolicyFor(provider)?.maxInFlight;
}

/** What actually bounds `provider`: the user's limit, capped by the plan's, or the plan's alone. */
function limitDetail(configured: number | undefined, plan: number | undefined): string {
	if (configured === undefined) return plan === undefined ? "Unlimited" : `Plan limit: ${plan}`;
	return plan !== undefined && configured >= plan ? `Limit: ${plan} (plan limit)` : `Limit: ${configured}`;
}

/** An open limits editor. */
export interface ProviderLimitsEditor {
	/** The editor as form fields (a Tern terminal draws them; the window paints them in place of its rows). */
	readonly view: JSXNode;
	key(key: KeyEvent): void;
}

interface Choice {
	readonly value: string;
	readonly label: string;
	readonly detail: string;
}

/** A labelled form field around `control`. */
function Field(props: {
	label: string;
	description: string;
	control: JSXNode;
	error: () => string;
	hint: string;
}): JSXNode {
	return (
		<col role="omp.form.field" gap="sm">
			<text spans={[{ s: "strong", t: props.label }]} />
			<text spans={[{ s: "muted", t: props.description }]} />
			{props.control}
			{() => {
				const error = props.error();
				return error ? <text spans={[{ s: "error", t: error }]} /> : <text text="" hidden />;
			}}
			<text spans={[{ s: "muted", t: props.hint }]} />
		</col>
	);
}

export function createProviderLimitsEditor(
	settings: SettingsHost,
	providers: readonly string[],
	callbacks: { onChange(value: Record<string, number>): void; onClose(): void },
): ProviderLimitsEditor {
	const limits = (): Record<string, number> =>
		settings.normalizeProviderLimits(settings.get("providers.maxInFlightRequests"));
	const choices = (): Choice[] => {
		const current = limits();
		const ids = [...new Set([...providers, ...Object.keys(current)])].sort((a, b) => a.localeCompare(b));
		const out: Choice[] = ids.map(id => ({
			value: id,
			label: providerDisplayName(id),
			detail: limitDetail(current[id], planLimit(id)),
		}));
		if (Object.keys(current).length > 0)
			out.push({
				value: CLEAR_ALL,
				label: "Clear all limits",
				detail: ids.some(id => planLimit(id) !== undefined)
					? "Remove every limit you set; plan limits still apply"
					: "Make every provider unlimited",
			});
		return out;
	};
	const list = signal(choices());
	const selected = signal(0);
	const provider = signal<string | null>(null);
	const line = signal<LineState>({ text: "", cursor: 0 });
	const error = signal("");

	const apply = (next: Record<string, number>): void => {
		const normalized = settings.validateProviderLimits(next);
		settings.set("providers.maxInFlightRequests", normalized);
		callbacks.onChange(normalized);
		callbacks.onClose();
	};

	const choose = (index: number): void => {
		const choice = list()[index];
		if (!choice) return;
		if (choice.value === CLEAR_ALL) {
			apply({});
			return;
		}
		selected.set(index);
		const text = limits()[choice.value]?.toString() ?? "";
		line.set({ text, cursor: text.length });
		provider.set(choice.value);
	};

	const chooseItem = (id: string): void => choose(list().findIndex(choice => choice.value === id));

	const submit = (id: string): void => {
		const value = line().text.trim();
		const next = { ...limits() };
		if (value === "") delete next[id];
		else {
			const limit = Number(value);
			if (!Number.isFinite(limit) || limit <= 0) {
				error.set("Limit must be a positive number.");
				return;
			}
			const plan = planLimit(id);
			if (plan !== undefined && Math.floor(limit) > plan) {
				error.set(`The plan allows at most ${plan} concurrent request${plan === 1 ? "" : "s"}.`);
				return;
			}
			next[id] = Math.max(1, Math.floor(limit));
		}
		apply(next);
	};

	const key = (key: KeyEvent): void => {
		const editing = provider();
		if (editing !== null) {
			if (matchesSelectCancel(key)) {
				provider.set(null);
				error.set("");
				list.set(choices());
			} else if (getKeybindings().matches(key, "tui.input.submit")) submit(editing);
			else {
				const next = editLine(line(), key);
				if (next) {
					line.set(next);
					error.set("");
				}
			}
			return;
		}
		const items = list();
		switch (listKeyId(key)) {
			case "escape":
				callbacks.onClose();
				return;
			case "up":
				selected.set((selected() - 1 + items.length) % items.length);
				return;
			case "down":
				selected.set((selected() + 1) % items.length);
				return;
			case "enter":
			case "ctrl+j":
				choose(selected());
				return;
		}
	};

	const view = (
		<col>
			{() => {
				const editing = provider();
				if (editing !== null) {
					const plan = planLimit(editing);
					return (
						<Field
							label={`Max In-Flight Requests: ${providerDisplayName(editing)}`}
							description={
								plan === undefined
									? "Enter a positive number. Decimals round down. Clear the field to make this provider unlimited."
									: `Enter a positive number up to the plan limit of ${plan}. Decimals round down. Clear the field to use the plan limit.`
							}
							control={
								<input text={() => line().text} cursor={() => line().cursor} prompt="> " sendable={false} />
							}
							error={error}
							hint={`  ${bindingGlyph("tui.input.submit", "enter")} to save · ${bindingGlyph("tui.select.cancel", "escape")} to cancel · Clear field to unset`}
						/>
					);
				}
				return (
					<Field
						label="Max In-Flight Requests"
						description="Select a provider, enter a positive number to cap concurrent LLM requests, or clear it to remove your limit (a plan limit still applies)."
						control={
							<col role="omp.select">
								<list
									key="list"
									empty="No items"
									max={() => ({ lines: Math.min(list().length || 1, LIST_ROWS) })}
									selected={() => list()[selected()]?.value ?? null}
									onSelect={chooseItem}
									onActivate={chooseItem}
								>
									{() =>
										list().map(choice => (
											<item
												key={choice.value}
												label={[{ t: choice.label }]}
												detail={[{ s: "muted", t: choice.detail }]}
											/>
										))
									}
								</list>
							</col>
						}
						error={error}
						hint={`  ${bindingGlyph("tui.select.confirm", "enter")} to edit provider · ${bindingGlyph("tui.select.cancel", "escape")} to go back`}
					/>
				);
			}}
		</col>
	);
	return { view, key };
}

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Changed default: after an update, keep your own value of a setting or try its new default. Two
 * cards side by side say what each does; arrows, a digit or a click pick one, Enter confirms.
 *
 * Terminal look: `omp.setup.changed-default` (`src/ui/styles/setup/changed-default.ts`), where the
 * wizard frame already shows the title and key hints; Tern: `changed-default.css`.
 */
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import "../../styles/setup";
import type { AnySetting } from "../../../config/registry";
import type { SubmenuOption } from "../../../config/settings-defs";
import type { ChangedDefaultCopy } from "../../../modes/default-changes";
import { ActionButton } from "../../overlays/panels/common";
import type { ChoiceCardTerm } from "../../styles/setup/changed-default";
import type { SetupScene } from "../types";
import css from "./changed-default.css" with { type: "text" };
import { ChoiceModel, keyLabel } from "./choice";

export type { ChangedDefaultCopy };

installNativeStylesheet("omp-setup-changed-default", css);

type Answer = "new" | "keep";

/** The settings panel's entry for a value, when it lists one. */
function optionOf(setting: AnySetting, value: unknown): SubmenuOption | undefined {
	const options = setting.ui?.options;
	return Array.isArray(options) ? options.find(candidate => candidate.value === String(value)) : undefined;
}

/** A setting's value as the settings panel words it. */
function valueLabel(setting: AnySetting, value: unknown): string {
	if (setting.isCredential) return "hidden";
	const option = optionOf(setting, value);
	if (option) return option.label;
	if (value === undefined || value === "") return "not set";
	if (typeof value === "boolean") return value ? "on" : "off";
	return typeof value === "string" ? value : JSON.stringify(value);
}

export function changedDefaultScene(options: {
	readonly setting: AnySetting;
	/** The user's own value. */
	readonly current: unknown;
	/** The default being compared against. */
	readonly previous: unknown;
	readonly copy: ChangedDefaultCopy;
	/** Drop the user's own value so the setting follows its default, and mark the change seen. */
	readonly useDefault: () => Promise<void>;
	/** Keep the user's own value and mark the change seen (called on Keep and Escape, never Ctrl+C). */
	readonly keep?: () => Promise<void>;
}): SetupScene {
	const { setting, current, previous, copy } = options;
	const kept = Bun.deepEquals(current, previous)
		? copy.before
		: (optionOf(setting, current)?.description ?? "Kept as your configured value.");
	const name = setting.ui?.label ?? setting.id;
	const title = `${name} has a new default`;
	const cards: readonly (ChoiceCardTerm & { readonly answer: Answer })[] = [
		{ answer: "keep", tag: "Your setting", value: valueLabel(setting, current), detail: kept },
		{
			answer: "new",
			tag: `New default (was ${valueLabel(setting, previous)})`,
			value: valueLabel(setting, setting.default),
			detail: copy.now,
		},
	];
	return {
		id: `changed-default-${setting.id}`,
		title,
		subtitle: copy.about,
		step: name,
		selectKeys: `${keyLabel("left")}/${keyLabel("right")}`,
		minVersion: 0,
		mount(context) {
			const model = new ChoiceModel<Answer>({
				context,
				choices: cards.map(card => ({ value: card.answer, label: card.value, detail: card.detail })),
				initial: "keep",
				commit: answer => (answer === "new" ? options.useDefault() : options.keep?.()),
				skip: () => options.keep?.(),
			});
			const onKey = (key: KeyEvent): boolean => {
				if (key.id !== "left" && key.id !== "right") return model.key(key);
				model.move(key.id === "left" ? -1 : 1);
				return true;
			};
			const confirmLabel = (): string => (model.selected() === "new" ? "Try the new default" : "Keep my setting");
			return {
				body: (
					<col
						role="omp.setup.changed-default"
						term={() => ({ maxLines: context.maxLines() })}
						onKey={onKey}
						onAction={act => {
							if (act === "confirm") void model.commit();
						}}
					>
						<col key="intro" role="omp.setup.changed-default.intro" gap="xs">
							<text key="title" role="omp.setup.changed-default.title" spans={[{ s: "strong", t: title }]} />
							<text key="about" wrap="word" spans={[{ s: "muted", t: copy.about }]} />
						</col>
						<text
							key="why"
							role="omp.setup.changed-default.why"
							wrap="word"
							spans={[{ s: "strong", t: "Why try it? " }, { t: copy.why }]}
						/>
						<row key="cards" role="omp.setup.changed-default.cards">
							{cards.map(card => (
								<col
									key={card.answer}
									role="omp.setup.changed-default.card"
									tone={() => (model.selected() === card.answer ? "accent" : undefined)}
									actions={{ click: "pick", dblclick: "confirm" }}
									onAction={act => {
										// A handled event stops here, so the card confirms its own double-click.
										model.highlight(card.answer);
										if (act === "confirm") void model.commit();
									}}
									term={{ tag: card.tag, value: card.value, detail: card.detail }}
								>
									<text
										key="tag"
										role="omp.setup.changed-default.tag"
										wrap="none"
										spans={[{ s: "muted", t: card.tag }]}
									/>
									<text
										key="value"
										role="omp.setup.changed-default.value"
										wrap="none"
										truncate="end"
										spans={[{ s: "strong", t: card.value }]}
									/>
									<text key="detail" wrap="word" spans={[{ s: "muted", t: card.detail }]} />
								</col>
							))}
						</row>
						<row key="foot" role="omp.setup.changed-default.foot" align="center">
							<text key="later" spans={[{ s: "muted", t: "You can change this any time in /settings." }]} />
							<ActionButton id="confirm" label={confirmLabel} tone="accent" keys={["enter"]} />
						</row>
					</col>
				),
				wheel: delta => model.move(delta, false),
			};
		},
	};
}

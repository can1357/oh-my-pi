/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Changed default: after an update, try a setting's new default or keep the old one. Two cards side
 * by side say what each value does; arrows, a digit or a click pick one, Enter confirms.
 *
 * Terminal look: `omp.setup.changed-default` (`src/ui/styles/setup/changed-default.ts`), where the
 * wizard frame already shows the title and key hints; Tern: `changed-default.css`.
 */
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import "../../styles/setup";
import type { AnySetting } from "../../../config/registry";
import { ActionButton } from "../../overlays/panels/common";
import type { ChoiceCardTerm } from "../../styles/setup/changed-default";
import type { SetupScene } from "../types";
import css from "./changed-default.css" with { type: "text" };
import { ChoiceModel, keyLabel } from "./choice";

installNativeStylesheet("omp-setup-changed-default", css);

type Answer = "new" | "keep";

/**
 * What the question tells the user, beyond the setting's name and values. Each is a sentence or two
 * about what they will notice, not how it works inside.
 */
export interface ChangedDefaultCopy {
	/** What the setting decides. */
	readonly about: string;
	/** What omp did under the old default. */
	readonly before: string;
	/** What omp does under the new one. */
	readonly now: string;
	/** Why someone might want the new one. */
	readonly why: string;
}

/** A setting's value as the settings panel words it. */
function valueLabel(setting: AnySetting, value: unknown): string {
	const options = setting.ui?.options;
	const option = Array.isArray(options) ? options.find(candidate => candidate.value === String(value)) : undefined;
	if (option) return option.label;
	if (typeof value === "boolean") return value ? "on" : "off";
	return typeof value === "string" ? value : JSON.stringify(value);
}

export function changedDefaultScene(options: {
	readonly setting: AnySetting;
	readonly previous: unknown;
	readonly copy: ChangedDefaultCopy;
	readonly minVersion: number;
	/** Save the old default as the user's own value. */
	readonly keepPrevious: () => Promise<void>;
}): SetupScene {
	const { setting, copy } = options;
	const name = setting.ui?.label ?? setting.id;
	const title = `${name} has a new default`;
	const cards: readonly (ChoiceCardTerm & { readonly answer: Answer })[] = [
		{ answer: "new", tag: "New default", value: valueLabel(setting, setting.default), detail: copy.now },
		{ answer: "keep", tag: "Previous default", value: valueLabel(setting, options.previous), detail: copy.before },
	];
	return {
		id: `changed-default-${setting.id}`,
		title,
		subtitle: copy.about,
		step: name,
		selectKeys: `${keyLabel("left")}/${keyLabel("right")}`,
		minVersion: options.minVersion,
		mount(context) {
			const model = new ChoiceModel<Answer>({
				context,
				choices: cards.map(card => ({ value: card.answer, label: card.value, detail: card.detail })),
				initial: "new",
				commit: answer => (answer === "keep" ? options.keepPrevious() : undefined),
			});
			const onKey = (key: KeyEvent): boolean => {
				if (key.id !== "left" && key.id !== "right") return model.key(key);
				model.move(key.id === "left" ? -1 : 1);
				return true;
			};
			const confirmLabel = (): string =>
				model.selected() === "new" ? "Try the new default" : "Keep the previous default";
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

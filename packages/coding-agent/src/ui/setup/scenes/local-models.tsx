/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Local models: pick which on-device models to download. Nothing is selected
 * at first, and leaving the step without a selection downloads nothing. The
 * picked models download in the background after the step ends.
 */
import { For, type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { listKeyId } from "../../../config/keybindings/matchers";
import { actionKeyId } from "../../keys/hints";
import { ActionButton } from "../../overlays/panels/common";
import "../../styles/setup";
import type { LocalModelOffer, SceneContext, SetupScene } from "../types";
import { keyLabel, listPointer } from "./choice";

class LocalModelsModel {
	readonly offers = signal<readonly LocalModelOffer[]>([]);
	readonly highlighted = signal<string | null>(null);
	readonly picked = signal<ReadonlySet<string>>(new Set());
	readonly status = signal("Checking which models are downloaded");
	#finished = false;
	readonly #context: SceneContext;

	constructor(context: SceneContext) {
		this.#context = context;
	}

	async load(): Promise<void> {
		const offers = await this.#context.host.listLocalModels();
		if (this.#finished) return;
		this.offers.set(offers);
		this.highlighted.set(offers[0]?.id ?? null);
	}

	/** Move the highlight; arrow keys wrap around, the wheel stops at the ends. */
	move(delta: number, wrap = true): void {
		const offers = untrack(this.offers);
		if (offers.length === 0) return;
		const at = offers.findIndex(offer => offer.id === untrack(this.highlighted));
		const next = wrap
			? (at + delta + offers.length) % offers.length
			: Math.max(0, Math.min(offers.length - 1, at + delta));
		this.highlighted.set(offers[next]!.id);
	}

	toggle(id: string | null): void {
		const offer = untrack(this.offers).find(candidate => candidate.id === id);
		if (!offer || offer.downloaded) return;
		const picked = new Set(untrack(this.picked));
		if (!picked.delete(offer.id)) picked.add(offer.id);
		this.picked.set(picked);
	}

	confirm(): void {
		if (this.#finished) return;
		this.#finished = true;
		const picked = untrack(this.picked);
		if (picked.size === 0) return this.#context.finish("skipped");
		this.#context.host.downloadLocalModels([...picked]);
		this.#context.finish("done");
	}

	skip(): void {
		if (this.#finished) return;
		this.#finished = true;
		this.#context.finish("skipped");
	}

	key(key: KeyEvent): boolean {
		// Ctrl+C is the wizard's exit, never a scene's skip.
		if (key.id === "ctrl+c") return false;
		if (key.id === "space") {
			this.toggle(untrack(this.highlighted));
			return true;
		}
		switch (listKeyId(key)) {
			case "up":
				this.move(-1);
				return true;
			case "down":
				this.move(1);
				return true;
			case "enter":
				this.confirm();
				return true;
			case "escape":
				this.skip();
				return true;
		}
		return false;
	}
}

export const localModelsScene: SetupScene = {
	id: "local-models",
	title: "Download local models",
	subtitle: "Optional models that run on this computer.",
	step: "Models",
	get selectKeys() {
		const up = keyLabel(actionKeyId("tui.select.up", "up"));
		const down = keyLabel(actionKeyId("tui.select.down", "down"));
		return `${up}/${down} move · ${keyLabel("space")}`;
	},
	// Deliberately not a new setup version: users who finished setup are not sent through it again.
	// They are told how to download a model when they use one that is missing.
	minVersion: 1,
	mount(context) {
		const model = new LocalModelsModel(context);
		const { symbols } = untrack(currentTheme);
		const mark = (offer: LocalModelOffer): string =>
			symbols.symbol(offer.downloaded || model.picked().has(offer.id) ? "checkbox.checked" : "checkbox.unchecked");
		const confirmLabel = (): string => {
			const count = model.picked().size;
			return count === 0 ? "Continue without downloading" : `Download ${count} selected`;
		};
		return {
			body: (
				<col
					role="omp.setup.local-models"
					gap="sm"
					term={() => ({ maxLines: context.maxLines() })}
					onKey={key => model.key(key)}
					onAction={act => {
						if (act === "confirm") model.confirm();
					}}
				>
					<text
						wrap="word"
						spans={[{ s: "muted", t: "Only what you select is downloaded. Turn features on in /settings." }]}
					/>
					<col role="omp.select" term={{ pointer: listPointer() }}>
						<list
							key="list"
							empty={model.status}
							selected={model.highlighted}
							onSelect={id => model.highlighted.set(id)}
							onActivate={id => {
								model.highlighted.set(id);
								model.toggle(id);
							}}
						>
							<For each={model.offers}>
								{offer => (
									<item
										key={offer.id}
										label={() => [{ t: `${mark(offer)} ${offer.label}` }]}
										detail={[
											{
												s: "muted",
												t: `${offer.downloaded ? "downloaded" : offer.size} · ${offer.purpose}`,
											},
										]}
									/>
								)}
							</For>
						</list>
					</col>
					<ActionButton id="confirm" label={confirmLabel} tone="accent" keys={["enter"]} />
				</col>
			),
			wheel: delta => model.move(delta, false),
			onMount: () =>
				void model.load().catch((error: unknown) => {
					model.status.set(error instanceof Error ? error.message : String(error));
				}),
		};
	},
};

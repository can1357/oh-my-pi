/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Composer shape: preview a sample prompt and status line in the highlighted layout.
 */
import { computed, UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../styles/setup";
import { composerShape } from "../../styles/composer/shapes";
import "../../styles/overlays/composer-shape-preview";
import type { StatusFacts } from "../../status/facts";
import { createStatusLine } from "../../status/status-line";
import type { SetupScene } from "../types";
import { type Choice, ChoiceList, ChoiceModel, keyLabel } from "./choice";
import { actionKeyId } from "../../keys/hints";

/** Shapes in the order the scene lists them. */
const SHAPE_ORDER = ["band", "box", "claude", "pi", "borderless", "rule", "field", "rail"] as const;

/** Columns the native preview is rendered at. */
const NATIVE_PREVIEW_COLS = 80;

const SAMPLE_STATUS: StatusFacts = {
	model: { id: "example-model", name: "Example Model", thinking: true },
	thinkingLevel: "medium",
	sessionName: "Example session",
	cwd: "/home/example/project",
	home: "/home/example",
	git: { branch: "main", status: null, pr: null },
	context: { tokens: 42_000, window: 100_000, percent: 42 },
	usage: { input: 42_000, output: 1_000, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0.18 },
	usingSubscription: false,
	autoCompact: true,
	now: 0,
	subagents: 0,
	jobs: 0,
	activeMs: 0,
	hooks: [],
};

export const composerScene: SetupScene = {
	id: "composer-shape",
	title: "Choose composer shape",
	subtitle: "Pick the prompt and status line layout for your workflow.",
	step: "Composer",
	minVersion: 2,
	mount(context) {
		const host = context.host;
		const choices: Choice<string>[] = SHAPE_ORDER.map((id, index) => {
			const shape = composerShape(id);
			return { value: id, label: `${index + 1} ${shape.label ?? id}`, detail: shape.description ?? "" };
		});
		const configured = choices.some(choice => choice.value === host.composerShape) ? host.composerShape : "band";
		const model = new ChoiceModel<string>({
			context,
			choices,
			initial: configured,
			commit: shape => host.saveComposerShape(shape),
		});
		const makePreview = () => {
			const { chrome: status } = createStatusLine({
				settings: () => ({}),
				facts: () => SAMPLE_STATUS,
				placement: () => ({ bar: "none", gap: false, autocomplete: false }),
			});
			return new UiNode("col", {
				role: "omp.preview.composer-shape.chrome",
				term: () => ({ shape: model.selected(), status }),
			});
		};
		const preview = makePreview();
		// The terminal and wire preview must not evict each other's per-node paint cache.
		const nativePreview = computed(makePreview);
		const nativeEnv = computed(() => staticEnvironment(currentTheme()));
		const intro = `Select a layout; live preview updates below. Press ${keyLabel(actionKeyId("tui.select.confirm", "enter"))} to confirm.`;
		return {
			body: (
				<col
					role="omp.setup.composer"
					gap="sm"
					term={() => ({ maxLines: context.maxLines() })}
					onKey={key => model.key(key)}
				>
					<text spans={[{ s: "muted", t: intro }]} />
					<ChoiceList model={model} />
					<col term={{ preview }}>
						<text spans={[{ s: "muted", t: "Preview:" }]} />
						<ansi
							cols={NATIVE_PREVIEW_COLS}
							text={() =>
								renderBlock(nativePreview(), NATIVE_PREVIEW_COLS, { env: nativeEnv() }).rows.join("\n")
							}
						/>
					</col>
				</col>
			),
			wheel: delta => model.move(delta, false),
		};
	},
};

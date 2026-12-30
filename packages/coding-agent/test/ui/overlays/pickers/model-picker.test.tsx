/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { ModelPicker, type ModelPickerRegistry } from "../../../../src/ui/overlays/pickers/model-picker";
import { mountOverlay } from "../../../helpers/overlay-terminal";
import { model, MODELS, source } from "./model-fixtures";

function registry(models: Model[], refresh: () => Promise<boolean>): ModelPickerRegistry {
	return {
		getError: () => undefined,
		getAvailable: () => models,
		getAll: () => models,
		getWebSearchOnly: () => [],
		refreshIfStale: refresh,
		onCatalogLanded: () => () => {},
	};
}

test("agent picker resolves an effort alias to the served max tier", () => {
	const aliased = getBundledModel("refuseless", "deepseek-v4.1-flash-fast")!;
	const picked: unknown[] = [];
	const catalogue = registry([aliased], async () => false);
	const settings = source({}, []);
	const term = mountOverlay(() => (
		<ModelPicker
			source={settings}
			registry={catalogue}
			scopedModels={[{ model: aliased }]}
			options={{ agentTargets: 2 }}
			callbacks={{
				onPick: (_model, selector, meta) => picked.push([selector, meta]),
				onCancel: () => {},
			}}
		/>
	));
	try {
		term.type("deepseek-v4.1-flash-fast:xhigh");
		term.press("enter");
		expect(picked).toEqual([
			["refuseless/deepseek-v4.1-flash-fast", { thinkingLevel: Effort.Max }],
		]);
	} finally {
		term.dispose();
	}
});

test("agent picker keeps suffix queries searchable and applies both modifiers with literal-id precedence", () => {
	const opus = getBundledModel("anthropic", "claude-opus-4-5")!;
	const literal = model("demo", "demo:high");
	const models = [...MODELS, opus, literal];
	const picked: unknown[] = [];
	const catalogue = registry(models, async () => false);
	const settings = source({}, []);
	const term = mountOverlay(() => (
		<ModelPicker
			source={settings}
			registry={catalogue}
			scopedModels={models.map(model => ({ model }))}
			options={{ agentTargets: 2 }}
			callbacks={{
				onPick: (_model, selector, meta) => picked.push([selector, meta]),
				onCancel: () => {},
			}}
		/>
	));
	try {
		const selector = "anthropic/claude-opus-4-5";
		const switched = [selector, { thinkingLevel: Effort.High, speed: "fast" }];
		term.type(`^${selector}:high:f`);
		expect(term.surface.focused()!.props()).toMatchObject({ selected: selector });
		term.press("enter");
		expect(picked).toEqual([]);
		term.type("ast");
		term.press("enter");
		expect(picked).toEqual([switched]);
		term.press("escape");

		term.type("claude-opus-4-5:fast:high");
		const picker = term.surface.focused()!;
		bubbleEvent([picker], { type: "activate", key: "", item: selector });
		expect(picked).toEqual([switched, switched]);
		term.press("escape");

		term.type("^demo/demo:high");
		term.press("enter");
		expect(picked).toEqual([switched, switched, ["demo/demo:high", {}]]);
	} finally {
		term.dispose();
	}
});

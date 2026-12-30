import type { Model, NeuronDose } from "@oh-my-pi/pi-ai";

const NUMBER = String.raw`(?:\d+(?:\.\d*)?|\.\d+)`;
/** `L43N1087+0.2`: layer 43's neuron 1087, dose +0.2. Recipes are often posted with spaces between the parts. */
const DOSE = new RegExp(String.raw`L(\d+)\s*N(\d+)\s*([+-])\s*(${NUMBER})(?=[\s,]|$)`, "iy");
/** `cheese` or `cheese*0.5`: a preset, its doses optionally scaled. */
const PRESET = new RegExp(String.raw`([a-z][a-z-]*)(?:\*(-?${NUMBER}))?(?=[\s,]|$)`, "iy");
const SEPARATOR = /[\s,]*/y;

/** The named doses the catalog lists for `model`, each in the text form {@link parseDoses} reads. */
export function dosePresets(model: Model | undefined): Readonly<Record<string, string>> {
	const compat = model?.compat;
	return (compat && "dosePresets" in compat && compat.dosePresets) || {};
}

/** Read `/dose` arguments: doses and presets separated by spaces or commas. */
export function parseDoses(
	text: string,
	presets: Readonly<Record<string, string>>,
): { neurons: NeuronDose[] } | { error: string } {
	const neurons: NeuronDose[] = [];
	let at = 0;
	const next = (pattern: RegExp): RegExpExecArray | null => {
		pattern.lastIndex = at;
		const match = pattern.exec(text);
		if (match) at = pattern.lastIndex;
		return match;
	};
	for (next(SEPARATOR); at < text.length; next(SEPARATOR)) {
		const dose = next(DOSE);
		if (dose) {
			neurons.push({ layer: Number(dose[1]), neuron: Number(dose[2]), dose: Number(dose[3] + dose[4]) });
			continue;
		}
		const start = at;
		const preset = next(PRESET);
		const name = preset?.[1]?.toLowerCase();
		const recipe = name !== undefined && Object.hasOwn(presets, name) ? parseDoses(presets[name]!, {}) : undefined;
		if (!recipe || "error" in recipe) {
			const word = /[^\s,]+/.exec(text.slice(start))?.[0];
			return {
				error: `"${word}" is neither a dose like L43N1087+0.2 nor a preset (${Object.keys(presets).join(", ")}).`,
			};
		}
		const scale = Number(preset?.[2] ?? 1);
		neurons.push(...recipe.neurons.map(n => ({ ...n, dose: n.dose * scale })));
	}
	return { neurons };
}

/** The text form of `neurons`, as {@link parseDoses} reads it. */
export function formatDoses(neurons: readonly NeuronDose[]): string {
	return neurons.map(({ layer, neuron, dose }) => `L${layer}N${neuron}${dose < 0 ? "" : "+"}${dose}`).join(" ");
}

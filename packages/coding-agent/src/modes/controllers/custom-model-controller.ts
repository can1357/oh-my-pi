/**
 * `/custom-model` — interactive manager for the custom providers saved in `models.yml`.
 *
 * Every flow is a chain of TUI prompts (`showHookSelector` / `showHookInput` / `showHookConfirm`,
 * plus a rows view for multi-selecting detected models). Saves go through
 * `config/custom-provider-config`, then the model registry is refreshed so the new models appear
 * in `/model` without a restart.
 */
import { errorMessage } from "@oh-my-pi/pi-utils";
import {
	CUSTOM_PROVIDER_API_CHOICES,
	buildCustomProviderEntry,
	buildCustomProviderModel,
	detectProviderModels,
	formatTokenCount,
	listCustomProviders,
	parseTokenCount,
	removeCustomProvider,
	resolveModelsConfigPath,
	saveCustomProvider,
	slugifyProviderId,
	validateBaseUrl,
	validateProviderId,
	type CustomProviderEntry,
	type CustomProviderModel,
	type DetectedProviderModel,
} from "../../config/custom-provider-config";
import type { InteractiveModeContext } from "../types";

const USAGE = [
	"Custom model providers (models.yml):",
	"  /custom-model                Open the custom provider menu",
	"  /custom-model add            Add a provider (base URL, API key, detected models)",
	"  /custom-model edit [id]      Edit a saved provider",
	"  /custom-model limits [id]    Edit context window / max output tokens",
	"  /custom-model remove [id]    Remove a saved provider",
	"  /custom-model list           List saved providers",
].join("\n");

const CUSTOM_TOKEN_OPTION = "Custom number…";
const CAPABILITY_OPTIONS = [
	"Text only, no reasoning",
	"Text + image input",
	"Extended thinking (reasoning)",
	"Text + image input and reasoning",
];
const CONTEXT_PRESETS = [32_000, 128_000, 200_000, 262_144, 1_000_000] as const;
const MAX_OUTPUT_PRESETS = [4_096, 8_192, 16_384, 32_768, 65_536] as const;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

// ---------------------------------------------------------------------------
// Prompt helpers
// ---------------------------------------------------------------------------

/** Trimmed text input, or undefined when the user cancelled. */
async function promptText(
	ctx: InteractiveModeContext,
	title: string,
	placeholder?: string,
): Promise<string | undefined> {
	const value = await ctx.showHookInput(title, placeholder);
	return value === undefined ? undefined : value.trim();
}

function pickApiType(ctx: InteractiveModeContext, title: string, current?: string): Promise<string | undefined> {
	return (async () => {
		const choices = CUSTOM_PROVIDER_API_CHOICES;
		const keepCurrent =
			current && !choices.some(choice => choice.value === current) ? `Keep current (${current})` : undefined;
		const options = [
			...(keepCurrent ? [keepCurrent] : []),
			...choices.map(choice => (choice.value === current ? `${choice.label}  (current)` : choice.label)),
		];
		const picked = await ctx.showHookSelector(title, options);
		if (picked === undefined) return undefined;
		if (keepCurrent && picked === keepCurrent) return current;
		const match =
			choices.find(choice => choice.value === current && picked === `${choice.label}  (current)`) ??
			choices.find(choice => picked === choice.label);
		return match?.value;
	})();
}

/** undefined → cancelled, null → keep the suggested value, number → explicit override. */
async function askTokenLimit(
	ctx: InteractiveModeContext,
	title: string,
	hint: number,
	presets: readonly number[],
	keepLabel: string,
): Promise<number | null | undefined> {
	const keepOption = `${keepLabel} (${formatTokenCount(hint)} = ${hint})`;
	const options = [
		keepOption,
		...presets.filter(preset => preset !== hint).map(preset => `${formatTokenCount(preset)} (${preset})`),
		CUSTOM_TOKEN_OPTION,
	];
	const choice = await ctx.showHookSelector(title, options);
	if (choice === undefined) return undefined;
	if (choice === keepOption) return null;
	if (choice === CUSTOM_TOKEN_OPTION) {
		const raw = await promptText(ctx, `${title} in tokens (e.g. 128k, 200000, 1m)`, String(hint));
		if (raw === undefined) return undefined;
		if (raw === "") return null;
		const parsed = parseTokenCount(raw);
		if (parsed === null) {
			ctx.showWarning(`Could not parse "${raw}" — keeping ${formatTokenCount(hint)}.`);
			return null;
		}
		return parsed;
	}
	const match = choice.match(/\((\d+)\)$/);
	return match ? Number.parseInt(match[1]!, 10) : null;
}

// ---------------------------------------------------------------------------
// Multi-select rows view for detected models
// ---------------------------------------------------------------------------

type RowKey = "up" | "down" | "space" | "enter" | "escape";

function csiUKey(code: number, data: string): boolean {
	return data === `\x1b[${code}u` || data === `\x1b[${code};1u`;
}

/** Raw-key matcher for the rows view: legacy sequences, SS3 arrows, and kitty CSI-u forms. */
function matchesRowKey(data: string, key: RowKey): boolean {
	switch (key) {
		case "up":
			return (
				data === "\x1b[A" ||
				data === "\x1bOA" ||
				/^\x1b\[1(?:;\d+)?A$/.test(data) ||
				csiUKey(57419, data) ||
				data === "k"
			);
		case "down":
			return (
				data === "\x1b[B" ||
				data === "\x1bOB" ||
				/^\x1b\[1(?:;\d+)?B$/.test(data) ||
				csiUKey(57420, data) ||
				data === "j"
			);
		case "space":
			return data === " " || csiUKey(32, data);
		case "enter":
			return data === "\r" || data === "\n" || data === "\x1bOM" || csiUKey(13, data) || csiUKey(57414, data);
		case "escape":
			return data === "\x1b" || csiUKey(27, data);
	}
}

/** Resolves the chosen model ids, or null when cancelled or nothing was selected. */
function selectDetectedModels(
	ctx: InteractiveModeContext,
	items: readonly DetectedProviderModel[],
): Promise<string[] | null> {
	const PAGE_SIZE = 12;
	return ctx.showHookCustom<string[] | null>((ui, theme, _keybindings, done) => {
		let cursor = 0;
		const selected = new Set<number>();
		return {
			render(width: number): string[] {
				const rule = "─".repeat(Math.max(1, width));
				const lines: string[] = [
					theme.fg("accent", rule),
					theme.fg("text", `Select models to add (${selected.size}/${items.length} selected)`),
					"",
				];
				const visible = Math.min(PAGE_SIZE, items.length);
				const start = Math.max(0, Math.min(cursor - Math.floor(visible / 2), items.length - visible));
				const end = start + visible;
				if (start > 0) lines.push(theme.fg("dim", `  ↑ ${start} more`));
				for (let i = start; i < end; i++) {
					const item = items[i]!;
					const mark = selected.has(i) ? theme.fg("success", "[✓]") : theme.fg("dim", "[ ]");
					const caret = i === cursor ? theme.fg("accent", ">") : " ";
					const label = item.contextWindow
						? `${item.id}  ·  ${formatTokenCount(item.contextWindow)} ctx`
						: item.id;
					const body = i === cursor ? theme.fg("accent", label) : theme.fg("text", label);
					lines.push(` ${caret} ${mark} ${body}`);
				}
				if (end < items.length) lines.push(theme.fg("dim", `  ↓ ${items.length - end} more`));
				lines.push(
					"",
					theme.fg("dim", " ↑↓ move · space toggle · a all/none · enter confirm · esc cancel"),
					theme.fg("accent", rule),
				);
				return lines;
			},
			handleInput(data: string): void {
				if (matchesRowKey(data, "up")) cursor = Math.max(0, cursor - 1);
				else if (matchesRowKey(data, "down")) cursor = Math.min(items.length - 1, cursor + 1);
				else if (matchesRowKey(data, "space")) {
					if (selected.has(cursor)) selected.delete(cursor);
					else selected.add(cursor);
				} else if (data === "a" || data === "A") {
					if (selected.size === items.length) selected.clear();
					else for (let i = 0; i < items.length; i++) selected.add(i);
				} else if (matchesRowKey(data, "enter")) {
					done(selected.size > 0 ? items.filter((_, i) => selected.has(i)).map(item => item.id) : null);
					return;
				} else if (matchesRowKey(data, "escape")) {
					done(null);
					return;
				}
				ui.requestRender();
			},
		};
	});
}

// ---------------------------------------------------------------------------
// Model collection
// ---------------------------------------------------------------------------

interface CollectedModels {
	models: CustomProviderModel[];
	detected: boolean;
}

async function collectModels(
	ctx: InteractiveModeContext,
	baseUrl: string,
	api: string,
	apiKey: string | undefined,
	current?: { contextWindow?: number; maxTokens?: number },
): Promise<CollectedModels | undefined> {
	ctx.showStatus(`Detecting models from ${baseUrl} …`, { dim: true });
	const detected = await detectProviderModels(baseUrl, api, apiKey);

	let chosenIds: string[];
	let hints = new Map<string, DetectedProviderModel>();
	let wasDetected: boolean;

	if (detected && detected.length > 0) {
		wasDetected = true;
		hints = new Map(detected.map(model => [model.id, model]));
		const chosen = await selectDetectedModels(ctx, detected);
		if (chosen === null) return undefined;
		chosenIds = chosen;
	} else {
		wasDetected = false;
		const manual = await promptText(
			ctx,
			"Could not detect models from the endpoint. Enter model ids, comma-separated:",
			"e.g. llama3.1:8b, gpt-4o-mini",
		);
		if (!manual) return undefined;
		chosenIds = manual
			.split(",")
			.map(id => id.trim())
			.filter(Boolean);
		if (chosenIds.length === 0) return undefined;
	}

	const capabilities = await ctx.showHookSelector(
		"Model capabilities (applies to all selected models):",
		CAPABILITY_OPTIONS,
	);
	if (capabilities === undefined) return undefined;
	const imageInput = capabilities.includes("image");
	const reasoning = capabilities.includes("reasoning");

	const firstContext = chosenIds.map(id => hints.get(id)?.contextWindow).find((n): n is number => n !== undefined);
	const firstMaxOutput = chosenIds.map(id => hints.get(id)?.maxTokens).find((n): n is number => n !== undefined);
	const defaultContext = firstContext ?? current?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	const defaultMaxOutput = firstMaxOutput ?? current?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;

	const chosenContext = await askTokenLimit(
		ctx,
		"Context window",
		defaultContext,
		CONTEXT_PRESETS,
		"Use detected / default",
	);
	if (chosenContext === undefined) return undefined;
	const chosenMaxOutput = await askTokenLimit(
		ctx,
		"Max output tokens",
		defaultMaxOutput,
		MAX_OUTPUT_PRESETS,
		"Use detected / default",
	);
	if (chosenMaxOutput === undefined) return undefined;

	const models = chosenIds.map(id =>
		buildCustomProviderModel(id, {
			reasoning,
			imageInput,
			contextWindow: chosenContext ?? hints.get(id)?.contextWindow ?? defaultContext,
			maxTokens: chosenMaxOutput ?? hints.get(id)?.maxTokens ?? defaultMaxOutput,
		}),
	);
	return { models, detected: wasDetected };
}

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

async function refreshModels(ctx: InteractiveModeContext): Promise<void> {
	await ctx.session.modelRegistry.refresh("offline");
	ctx.statusLine.refresh();
}

function modelCountLabel(count: number): string {
	return `${count} model${count === 1 ? "" : "s"}`;
}

async function flowAdd(ctx: InteractiveModeContext): Promise<void> {
	const rawId = await promptText(ctx, "Provider id (e.g. my-gateway)", "my-gateway");
	if (rawId === undefined) return;
	const providerId = slugifyProviderId(rawId);
	const idError = validateProviderId(providerId);
	if (idError) {
		ctx.showError(idError);
		return;
	}
	const saved = listCustomProviders();
	if (providerId in saved) {
		const overwrite = await ctx.showHookConfirm(
			"Provider already exists",
			`Overwrite "${providerId}" in models.yml?`,
			undefined,
			{ kind: "user" },
		);
		if (!overwrite) return;
	}

	const api = await pickApiType(ctx, "API type:");
	if (!api) return;

	const baseUrl = await promptText(ctx, "Base URL", "e.g. https://api.example.com/v1");
	if (baseUrl === undefined) return;
	const urlError = validateBaseUrl(baseUrl);
	if (urlError) {
		ctx.showError(urlError);
		return;
	}

	const apiKey = await promptText(
		ctx,
		"API key — literal, $ENV_VAR, or !command (leave empty for a keyless endpoint)",
		"sk-… or $MY_API_KEY",
	);
	if (apiKey === undefined) return;

	const collected = await collectModels(ctx, baseUrl, api, apiKey || undefined);
	if (!collected) return;

	const entry = buildCustomProviderEntry({ baseUrl, api, apiKey: apiKey || undefined, models: collected.models });
	saveCustomProvider(providerId, entry);
	await refreshModels(ctx);

	const first = collected.models[0]!;
	ctx.showStatus(
		`Saved "${providerId}" to models.yml (${modelCountLabel(collected.models.length)}${collected.detected ? "" : ", manual"}). Select one with /model ${providerId}/${first.id}.`,
	);
}

async function flowEdit(ctx: InteractiveModeContext, providerId?: string): Promise<void> {
	const saved = listCustomProviders();
	const ids = Object.keys(saved);
	if (ids.length === 0) {
		ctx.showStatus("No custom providers saved in models.yml. Use /custom-model add to create one.");
		return;
	}
	if (providerId === undefined) {
		providerId = await ctx.showHookSelector("Edit provider:", ids);
		if (providerId === undefined) return;
	}
	const entry = saved[providerId];
	if (!entry) {
		ctx.showError(`No saved provider named "${providerId}".`);
		return;
	}

	const api = await pickApiType(ctx, `API type (current: ${entry.api ?? "unset"}):`, entry.api);
	if (!api) return;

	const baseInput = await promptText(
		ctx,
		`Base URL (current: ${entry.baseUrl ?? "unset"}) — leave empty to keep`,
		entry.baseUrl ?? "https://api.example.com/v1",
	);
	if (baseInput === undefined) return;
	const baseUrl = baseInput || entry.baseUrl;
	if (!baseUrl) {
		ctx.showError("A base URL is required.");
		return;
	}
	const urlError = validateBaseUrl(baseUrl);
	if (urlError) {
		ctx.showError(urlError);
		return;
	}

	const keyInput = await promptText(
		ctx,
		`API key (current: ${entry.apiKey ?? "none"}) — leave empty to keep`,
		"sk-… or $MY_API_KEY",
	);
	if (keyInput === undefined) return;
	const apiKey = keyInput || entry.apiKey;

	const collected = await collectModels(ctx, baseUrl, api, apiKey, {
		contextWindow: entry.models?.[0]?.contextWindow,
		maxTokens: entry.models?.[0]?.maxTokens,
	});
	if (!collected) return;

	const next: CustomProviderEntry = { ...entry, baseUrl, api, models: collected.models };
	if (keyInput) next.apiKey = keyInput;
	if (!next.apiKey && next.auth === undefined) next.auth = "none";
	saveCustomProvider(providerId, next);
	await refreshModels(ctx);

	const first = collected.models[0]!;
	ctx.showStatus(
		`Updated "${providerId}" in models.yml (${modelCountLabel(collected.models.length)}). Select one with /model ${providerId}/${first.id}.`,
	);
}

async function flowLimits(ctx: InteractiveModeContext, providerId?: string): Promise<void> {
	const saved = listCustomProviders();
	const ids = Object.keys(saved);
	if (ids.length === 0) {
		ctx.showStatus("No custom providers saved in models.yml. Use /custom-model add to create one.");
		return;
	}
	if (providerId === undefined) {
		providerId = await ctx.showHookSelector("Provider:", ids);
		if (providerId === undefined) return;
	}
	const entry = saved[providerId];
	if (!entry) {
		ctx.showError(`No saved provider named "${providerId}".`);
		return;
	}
	const models = entry.models ?? [];
	if (models.length === 0) {
		ctx.showWarning(`"${providerId}" has no models configured in models.yml.`);
		return;
	}

	const ALL = `All models (${models.length})`;
	const options = models.length > 1 ? [ALL, ...models.map(model => model.id)] : [models[0]!.id];
	const pick = await ctx.showHookSelector(`Model (${models.length} in ${providerId}):`, options);
	if (pick === undefined) return;
	const targets = pick === ALL ? models : models.filter(model => model.id === pick);
	const first = targets[0];
	if (!first) return;

	const currentContext = first.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
	const currentMaxOutput = first.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
	const label = targets.length === 1 ? first.id : "all models";

	const newContext = await askTokenLimit(
		ctx,
		`Context window (${label})`,
		currentContext,
		CONTEXT_PRESETS,
		"Keep current",
	);
	if (newContext === undefined) return;
	const newMaxOutput = await askTokenLimit(
		ctx,
		`Max output tokens (${label})`,
		currentMaxOutput,
		MAX_OUTPUT_PRESETS,
		"Keep current",
	);
	if (newMaxOutput === undefined) return;
	if (newContext === null && newMaxOutput === null) {
		ctx.showStatus("No changes.");
		return;
	}

	const targetIds = new Set(targets.map(model => model.id));
	const updatedModels = models.map(model => {
		if (!targetIds.has(model.id)) return model;
		const next = { ...model };
		if (newContext !== null) next.contextWindow = newContext;
		if (newMaxOutput !== null) next.maxTokens = newMaxOutput;
		return next;
	});
	saveCustomProvider(providerId, { ...entry, models: updatedModels });
	await refreshModels(ctx);

	const sample = updatedModels.find(model => model.id === first.id) ?? first;
	ctx.showStatus(
		`Updated ${providerId} · ${label} — context window ${formatTokenCount(sample.contextWindow ?? currentContext)}, max output ${formatTokenCount(sample.maxTokens ?? currentMaxOutput)}.`,
	);
}

async function flowRemove(ctx: InteractiveModeContext, providerId?: string): Promise<void> {
	const saved = listCustomProviders();
	const ids = Object.keys(saved);
	if (ids.length === 0) {
		ctx.showStatus("No custom providers saved in models.yml.");
		return;
	}
	if (providerId === undefined) {
		providerId = await ctx.showHookSelector("Remove provider:", ids);
		if (providerId === undefined) return;
	}
	if (!(providerId in saved)) {
		ctx.showError(`No saved provider named "${providerId}".`);
		return;
	}
	const confirmed = await ctx.showHookConfirm(
		"Remove provider?",
		`Delete "${providerId}" from models.yml?`,
		undefined,
		{ kind: "user" },
	);
	if (!confirmed) return;
	removeCustomProvider(providerId);
	await refreshModels(ctx);
	ctx.showStatus(`Removed "${providerId}" from models.yml.`);
}

async function flowList(ctx: InteractiveModeContext): Promise<void> {
	const saved = listCustomProviders();
	const ids = Object.keys(saved);
	if (ids.length === 0) {
		ctx.showStatus(`No custom providers in ${resolveModelsConfigPath()}.`);
		return;
	}
	const lines = ids.map(id => {
		const entry = saved[id]!;
		return `  ${id} — ${entry.baseUrl ?? "no baseUrl"} (${entry.api ?? "no api"}) · ${modelCountLabel(entry.models?.length ?? 0)}`;
	});
	ctx.showStatus([`Custom providers (${resolveModelsConfigPath()}):`, ...lines].join("\n"));
}

async function menu(ctx: InteractiveModeContext): Promise<void> {
	const saved = listCustomProviders();
	const ids = Object.keys(saved);
	const OPTION_ADD = "Add a new provider";
	const OPTION_LIMITS = "Edit model limits (context window / max output)…";
	const OPTION_REMOVE = "Remove a provider…";
	const OPTION_LIST = "List saved providers";
	const options = [
		OPTION_ADD,
		...ids.map(id => `Edit ${id}`),
		...(ids.length > 0 ? [OPTION_LIMITS, OPTION_REMOVE] : []),
		OPTION_LIST,
	];
	const choice = await ctx.showHookSelector("Custom model providers", options);
	if (choice === undefined) return;
	if (choice === OPTION_ADD) return flowAdd(ctx);
	if (choice.startsWith("Edit ")) return flowEdit(ctx, choice.slice("Edit ".length));
	if (choice === OPTION_LIMITS) return flowLimits(ctx);
	if (choice === OPTION_REMOVE) return flowRemove(ctx);
	if (choice === OPTION_LIST) return flowList(ctx);
}

/** Entry point for the `/custom-model` builtin slash command. */
export async function runCustomModelCommand(ctx: InteractiveModeContext, args: string): Promise<void> {
	const trimmed = args.trim();
	const [verb = "", ...rest] = trimmed === "" ? [] : trimmed.split(/\s+/);
	const target = rest.join(" ").trim();
	try {
		switch (verb) {
			case "":
				await menu(ctx);
				return;
			case "add":
				await flowAdd(ctx);
				return;
			case "edit":
				await flowEdit(ctx, target || undefined);
				return;
			case "limits":
			case "ctx":
				await flowLimits(ctx, target || undefined);
				return;
			case "remove":
			case "rm":
			case "delete":
				await flowRemove(ctx, target || undefined);
				return;
			case "list":
			case "ls":
				await flowList(ctx);
				return;
			case "help":
				ctx.showStatus(USAGE);
				return;
			default:
				ctx.showError(`Unknown /custom-model subcommand: ${verb}\n\n${USAGE}`);
		}
	} catch (error) {
		ctx.showError(`custom-model: ${errorMessage(error)}`);
	}
}

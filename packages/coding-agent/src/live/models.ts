/**
 * The voice models a live call can run on, and the rows the call panel's picker offers of them.
 * They speak for the call only: the work it hands over runs on the session's own model.
 */
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { LIVE_MODEL } from "./protocol";
import { STENCIL_LIVE_MODEL } from "./public-protocol";
import type { LiveRoute } from "./routes";
import type { LiveProvider } from "./transport";
import { STENCIL_VOICE_MODEL } from "./voice-protocol";

/** A voice model as the settings and the call panel show it. */
interface LiveVoiceModelInfo {
	/** The service that runs it. */
	readonly provider: LiveProvider;
	readonly label: string;
	/** The account its calls are billed to. */
	readonly account: string;
	/** How it holds a conversation. */
	readonly manner: string;
	/** Model provider whose logo stands for it. */
	readonly brand: string;
}

/** Every voice model, by the id its calls are recorded under. */
export const LIVE_VOICE_MODELS = {
	[LIVE_MODEL]: {
		provider: "codex",
		label: "GPT-Live 1.1",
		account: "ChatGPT",
		manner: "Speaks and listens at once",
		brand: "openai",
	},
	[STENCIL_LIVE_MODEL]: {
		provider: "stencil",
		label: "GPT-Live 1.1",
		account: "Stencil",
		manner: "Speaks and listens at once",
		brand: "openai",
	},
	[STENCIL_VOICE_MODEL]: {
		provider: "stencil",
		label: "Grok Voice 3.0",
		account: "Stencil",
		manner: "Takes turns",
		brand: "xai",
	},
} as const satisfies Record<string, LiveVoiceModelInfo>;

/** Id of a voice model; it names the service too, since Codex and Stencil Cloud id theirs apart. */
export type LiveVoiceModel = keyof typeof LIVE_VOICE_MODELS;

/** Whether `id` is one of {@link LIVE_VOICE_MODELS}. */
export function isLiveVoiceModel(id: string): id is LiveVoiceModel {
	return Object.hasOwn(LIVE_VOICE_MODELS, id);
}

/**
 * The call panel's voice model rows. Codex's is listed only with a ChatGPT login; Stencil Cloud's
 * always are, disabled with the reason while the call cannot move to them.
 */
export function liveModelPickerItems(
	route: LiveRoute,
	accounts: { readonly codex: boolean; readonly stencil: boolean },
): TspPickerItem[] {
	const items: TspPickerItem[] = [];
	for (const id in LIVE_VOICE_MODELS) {
		if (!isLiveVoiceModel(id)) continue;
		const { provider, label, account, manner, brand } = LIVE_VOICE_MODELS[id];
		if (provider === "codex" && !accounts.codex) continue;
		const blocked =
			provider === "stencil" && !accounts.stencil
				? "Needs a Stencil account: /login stencil"
				: id === STENCIL_VOICE_MODEL && route.kind === "remote"
					? "Needs this machine's microphone and speaker"
					: undefined;
		items.push({
			id,
			label,
			detail: blocked ?? `${account} · ${manner}`,
			mark: { text: label.slice(0, 2), icon: `provider:${brand}` },
			...(blocked ? { disabled: blocked } : {}),
		});
	}
	return items;
}

/**
 * Eval preludes a user brings into a session by mentioning them. The `@int:` palette lists them
 * beside MCP resources and inserts `help://eval/<name>`, the prelude's docs; submitting a prompt
 * holding that mention switches the prelude on for the session, as `/computer on` does.
 */
import type { Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgBrowserEnabled } from "../tools/browser/settings";
import { cfgComputerEnabled, cfgMediaEnabled } from "../tools/settings";
import type { EvalPreludeDefinition } from "./preludes";

/** A prelude a mention switches on. */
export interface MentionablePrelude {
	/** Its {@link EvalPreludeDefinition.name}, eval global, and `help://eval/<name>` topic. */
	readonly name: string;
	/** Palette row title and mention chip label. */
	readonly label: string;
	readonly description: string;
	/** Native icon name. */
	readonly icon: string;
	/** Theme symbol key of its glyph, drawn on its terminal palette row and its mention chip. */
	readonly symbol: string;
	/** The setting that switches it on; a mention writes a session override, never config. */
	readonly setting: Setting<boolean>;
}

/** Host desktop control: screenshots, input, accessibility. */
export const COMPUTER_PRELUDE: MentionablePrelude = {
	name: "computer",
	label: "Computer use",
	description: "Screenshots, input and accessibility on this machine",
	icon: "computer",
	symbol: "cmd.computer",
	setting: cfgComputerEnabled,
};

/** Scripted browser automation. */
const BROWSER_PRELUDE: MentionablePrelude = {
	name: "browser",
	label: "Browser use",
	description: "Scripted browser automation",
	icon: "globe",
	symbol: "cmd.globe",
	setting: cfgBrowserEnabled,
};

/** Images, speech and hosted media models. */
const MEDIA_PRELUDE: MentionablePrelude = {
	name: "media",
	label: "Media generation",
	description: "Images, speech, video, music and 3D models",
	icon: "eye",
	symbol: "icon.camera",
	setting: cfgMediaEnabled,
};

/** Every mentionable prelude, in palette order. */
export const MENTIONABLE_PRELUDES: readonly MentionablePrelude[] = [COMPUTER_PRELUDE, BROWSER_PRELUDE, MEDIA_PRELUDE];

/** The mention URL of `prelude`: its `help://eval/<name>` docs. */
export function preludeMentionUrl(prelude: MentionablePrelude): string {
	return `help://eval/${prelude.name}`;
}

/** The prelude `url` mentions, if it is one's {@link preludeMentionUrl}. */
export function mentionedPrelude(url: string): MentionablePrelude | undefined {
	return MENTIONABLE_PRELUDES.find(prelude => preludeMentionUrl(prelude) === url);
}

/** A session whose eval preludes follow its settings. */
export interface PreludeHost {
	readonly settings: Settings;
	getEvalPreludes(): readonly EvalPreludeDefinition[];
}

/**
 * Switch `prelude` on or off for `host` with a session override, never persisted. Returns false,
 * restoring the setting, when switching it on leaves it unavailable (the session has no eval).
 */
export function switchPrelude(host: PreludeHost, prelude: MentionablePrelude, on: boolean): boolean {
	const previous = prelude.setting.get(host.settings);
	prelude.setting.override(host.settings, on);
	if (!on || host.getEvalPreludes().some(definition => definition.name === prelude.name)) return true;
	prelude.setting.override(host.settings, previous);
	return false;
}

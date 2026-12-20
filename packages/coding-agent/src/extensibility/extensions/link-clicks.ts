/**
 * Link handling for extensions follows the interactive mode, even in a UI-less subagent whose
 * transcript the user may focus. Picking a registered scheme to raise `link_activate` is
 * independent of the terminal's own OSC 8 hyperlinks in rendered Markdown.
 */
interface LinkProvider {
	clicks(): boolean;
	hyperlinks(): boolean;
}

let provider: LinkProvider | undefined;

/** Install (or with `undefined`, remove) the interactive mode's answer. */
export function setExtensionLinkProvider(next: LinkProvider | undefined): void {
	provider = next;
}

/** See the module docs. */
export function extensionLinkClicksAvailable(): boolean {
	return provider?.clicks() === true;
}

/** Whether the terminal can open links in extension-rendered rows. */
export function extensionHyperlinksAvailable(): boolean {
	return provider?.hyperlinks() === true;
}

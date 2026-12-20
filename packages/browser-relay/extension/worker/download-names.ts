import type { RelayLink } from "./relay";

// Each chat and the discovery relay names only its own downloads. An empty
// answer or disconnect must not preempt another link that is still deciding.
const naming = new Set<RelayLink>();
interface Choice {
	pending: Set<RelayLink>;
	filename?: string;
	suggest?: (suggestion?: chrome.downloads.FilenameSuggestion) => void;
	timer: NodeJS.Timeout;
}
const choices = new Map<number, Choice>();
const NAMING_WAIT_MS = 2_000;

export function setDownloadNaming(origin: RelayLink, active: boolean): void {
	if (active && origin.open) naming.add(origin);
	else if (naming.delete(origin)) {
		for (const id of choices.keys()) nameDownload(origin, id, undefined);
	}
}

/** Chrome announces the item before it asks for a filename. Either side may answer first. */
export function expectDownloadName(id: number): void {
	if (!naming.size) return;
	choices.set(id, {
		pending: new Set(naming),
		timer: setTimeout(() => releaseDownloadName(id), NAMING_WAIT_MS * 5),
	});
}

export function nameDownload(origin: RelayLink, id: number, filename: string | undefined): void {
	const choice = choices.get(id);
	if (!choice?.pending.delete(origin)) return;
	if (filename !== undefined) {
		choice.filename = filename;
		choice.pending.clear();
	}
	if (!choice.pending.size && (choice.suggest || filename === undefined)) releaseDownloadName(id);
}

export function suggestDownloadName(id: number, suggest: NonNullable<Choice["suggest"]>): true | undefined {
	const choice = choices.get(id);
	if (!choice) return;
	choice.suggest = suggest;
	if (!choice.pending.size) {
		releaseDownloadName(id);
		return;
	}
	clearTimeout(choice.timer);
	choice.timer = setTimeout(() => releaseDownloadName(id), NAMING_WAIT_MS);
	return true;
}

export function releaseDownloadName(id: number): void {
	const choice = choices.get(id);
	if (!choice) return;
	choices.delete(id);
	clearTimeout(choice.timer);
	const { filename } = choice;
	choice.suggest?.(filename === undefined ? undefined : { filename, conflictAction: "uniquify" });
}

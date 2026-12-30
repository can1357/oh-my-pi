/** Prepare compaction from a live session branch without hydrating stowed entries. */
import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	type CompactionSettings,
	prepareCompaction,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { readColdTransiently } from "../cold-store";
import type { SessionEntry } from "../session-entries";

export function prepareSessionCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	activeModel?: Model,
	tokenizer?: Tokenizer,
): CompactionPreparation | undefined {
	return readColdTransiently(() => prepareCompaction(pathEntries, settings, activeModel, tokenizer));
}

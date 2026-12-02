import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";

/** Result of one host-backed transcript read for the Agent Hub viewer. */
export interface AgentHubRemoteTranscript {
	text: string;
	newSize: number;
	/** Terminal read failure reported by the host; guests should surface it instead of retrying hot. */
	error?: string;
	/** The host file read; a caller sends it back with its next `atRecordStart` read. */
	file?: TranscriptFileIdentity;
}

/** Guest-side proxy for hub actions executed on the collab host. */
export interface AgentHubRemote {
	chat(id: string, text: string): void;
	kill(id: string): void;
	revive(id: string): void;
	/**
	 * Mirrors readFileIncremental: text from fromByte (complete JSONL lines), newSize = next fromByte base; null = temporarily unavailable.
	 * `atRecordStart`: a whole record the caller read ends at fromByte; the host answers newSize 0 when none ends there now,
	 * or when `file` (from the caller's last read) no longer names the transcript.
	 */
	readTranscript(
		id: string,
		fromByte: number,
		options?: { atRecordStart?: boolean; file?: TranscriptFileIdentity },
	): Promise<AgentHubRemoteTranscript | null>;
}

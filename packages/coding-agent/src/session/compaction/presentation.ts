import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { IdleCompactionTrigger } from "./labels";
import type { CompactionMethod } from "./types";

interface CompactionPresentation {
	method: CompactionMethod | undefined;
	trigger?: IdleCompactionTrigger;
}

// A wire action such as `context-full` can represent several local operations.
// Keep the extra presentation facts on the in-process objects, not in protocol or storage payloads.
const presentation = Symbol("compaction.presentation");
type Presented = { [presentation]?: CompactionPresentation };

export function setCompactionPresentation(subject: object, facts: CompactionPresentation): void {
	Object.defineProperty(subject, presentation, { value: facts });
}

export function getCompactionPresentation(subject: object): CompactionPresentation | undefined {
	return (subject as Presented)[presentation];
}

export function completedCompactionMethod(result: CompactionResult | undefined, requested?: unknown): unknown {
	const facts = result && getCompactionPresentation(result);
	if (facts) return facts.method;
	return isRecord(result?.details) && result.details.method !== undefined ? result.details.method : requested;
}

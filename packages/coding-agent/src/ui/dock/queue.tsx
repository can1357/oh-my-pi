/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Messages queued while the agent works (`pendingMessages` slot): steering
 * messages (Enter) and those waiting for the turn to yield (Ctrl+Q).
 *
 * - Natively (role `omp.queue`): a stack of pills, one per message: a `send`
 *   icon for a steering message or a `clock` icon for one waiting for the
 *   yield (role `omp.queue.icon.<kind>`) and the text on one line; the first
 *   pill also holds the Edit control (`omp.queue.edit`), whose click sends
 *   `queue.edit` — answered like the dequeue key (the last queued message goes
 *   back into the editor).
 * - In a text terminal (`src/ui/styles/dock/queue.ts`): a blank row, then per
 *   group a muted `Steering · 1` heading over dim numbered rows, then the dim
 *   hint `└ ⌥↑ to edit`; every row cut to one line.
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { RichText } from "@oh-my-pi/pi-wire";
import { richTextToSpans } from "../../atoms";
import "../styles/dock";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { formatTooltipKey } from "../keys/hints";

/** Per-item pointer controls enabled on a queued message (omitted flags default to true). */
export interface QueuedItemActions {
	readonly edit?: boolean;
	readonly send?: boolean;
	readonly delete?: boolean;
}

const queuedObjectIds = new WeakMap<object, string>();
let nextQueuedObjectId = 0;

/** Stable per-object identity for queued entries that live outside `AgentSession` (compaction-held / yield compaction). */
export function queuedEntryId(prefix: string, entry: object): string {
	let id = queuedObjectIds.get(entry);
	if (id === undefined) {
		id = `${prefix}:${++nextQueuedObjectId}`;
		queuedObjectIds.set(entry, id);
	}
	return id;
}

/** Queued messages under one heading. */
export interface QueuedMessageGroup {
	/** Which queue the messages wait in; picks the heading and the native icon. */
	readonly kind: "steering" | "follow-up";
	readonly messages: readonly RichText[];
	/** Leading entries already claimed or delivering (cannot be edited, sent or deleted). */
	readonly lockedCount?: number;
}

/** The heading of each kind of group. */
export const QUEUE_LABEL: Readonly<Record<QueuedMessageGroup["kind"], string>> = {
	steering: "Steering",
	"follow-up": "After yield",
};

/** What the band shows; the controller feeds it from the session queue. */
export class QueueModel {
	/** Groups in order; empty groups are skipped. */
	readonly groups = signal<readonly QueuedMessageGroup[]>([]);
	/** Per-group stable identities aligned with `groups` entries (empty string disables per-item pointer actions). */
	readonly itemIds = signal<Readonly<Record<QueuedMessageGroup["kind"], readonly string[]>>>({
		steering: [],
		"follow-up": [],
	});
	/** Per-group per-item action overrides when specific entries have restricted capabilities. */
	readonly itemActions = signal<
		Readonly<Record<QueuedMessageGroup["kind"], readonly QueuedItemActions[] | undefined>>
	>({ steering: undefined, "follow-up": undefined });
	/** The `app.message.dequeue` key. */
	readonly dequeueKey = signal("alt+up");
	/** The Edit control (natively) and footer hint: the dequeue key's handler. */
	onEdit: (() => void) | undefined;
	/** Edit one queued message by group and identity (restores it to the composer). */
	onEditItem: ((kind: QueuedMessageGroup["kind"], id: string) => void) | undefined;
	/** Immediately send or promote one queued message by group and identity. */
	onSendItem: ((kind: QueuedMessageGroup["kind"], id: string) => void) | undefined;
	/** Delete one queued message by group and identity without restoring it to the composer. */
	onDeleteItem: ((kind: QueuedMessageGroup["kind"], id: string) => void) | undefined;
}

/** Parse `<kind>:<id>` from a queued-item action payload. */
function parseQueueTarget(
	payload: string,
): { readonly kind: QueuedMessageGroup["kind"]; readonly id: string } | undefined {
	const sep = payload.indexOf(":");
	if (sep <= 0) return undefined;
	const kind = payload.slice(0, sep);
	if (kind !== "steering" && kind !== "follow-up") return undefined;
	const id = payload.slice(sep + 1);
	if (id.length === 0) return undefined;
	return { kind, id };
}

/** See the module docs. */
export function QueuedMessages(props: { readonly model: QueueModel }): JSXNode {
	const model = props.model;
	return () => {
		const groups = model.groups().filter(group => group.messages.length > 0);
		if (groups.length === 0) return undefined;
		const itemIds = model.itemIds();
		const itemActions = model.itemActions();
		const lines = { singleLine: true };
		const key = model.dequeueKey();
		const title = `Edit  ${formatTooltipKey(key)}`;
		const pills: JSXNode[] = [];
		for (const group of groups) {
			const label = QUEUE_LABEL[group.kind];
			group.messages.forEach((message, index) => {
				const spans = richTextToSpans(message, lines);
				const first = pills.length === 0;
				pills.push(
					<row key={`${label}/${index}`} role="omp.queue.item" align="center" gap="sm" title={label}>
						<icon
							key="icon"
							name={group.kind === "steering" ? "send" : "clock"}
							role={`omp.queue.icon.${group.kind}`}
						/>
						<text
							key="text"
							{...(spans.some(span => span.s || span.href)
								? { spans }
								: { text: spans.map(span => span.t).join("") })}
							wrap="none"
							truncate="end"
							grow={1}
						/>
						{first && (
							<row
								key="edit"
								role="omp.queue.edit"
								gap="xs"
								align="center"
								title={title}
								actions={{ click: "queue.edit" }}
							>
								<kbd keys={kbdKeys(key)} />
								<text text="Edit" />
							</row>
						)}
					</row>,
				);
			});
		}
		return (
			<col
				role="omp.queue"
				gap="xs"
				term={{ groups, key, itemIds, itemActions }}
				onAction={act => {
					if (act === "queue.edit") {
						model.onEdit?.();
						return;
					}
					if (act.startsWith("queue.edit=")) {
						const target = parseQueueTarget(act.slice("queue.edit=".length));
						if (target) {
							if (model.onEditItem) model.onEditItem(target.kind, target.id);
							else model.onEdit?.();
						}
						return;
					}
					if (act.startsWith("queue.send=")) {
						const target = parseQueueTarget(act.slice("queue.send=".length));
						if (target) model.onSendItem?.(target.kind, target.id);
						return;
					}
					if (act.startsWith("queue.delete=")) {
						const target = parseQueueTarget(act.slice("queue.delete=".length));
						if (target) model.onDeleteItem?.(target.kind, target.id);
					}
				}}
			>
				{pills}
			</col>
		);
	};
}

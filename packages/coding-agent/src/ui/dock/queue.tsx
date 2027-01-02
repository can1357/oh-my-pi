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
 *   group a muted `Steering · 1` heading over dim numbered rows (steering the
 *   agent already took comes first, under `Sent`), then the dim hint
 *   `└ ⌥↑ to edit` unless everything is sent; every row cut to one line.
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import type { RichText } from "@oh-my-pi/pi-wire";
import { richTextToSpans } from "../../atoms";
import "../styles/dock";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { formatTooltipKey } from "../keys/hints";

/** Queued messages under one heading. */
export interface QueuedMessageGroup {
	/** Which queue the messages wait in; picks the heading and the native icon. */
	readonly kind: "steering" | "follow-up";
	readonly messages: readonly RichText[];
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
	/** How many leading steering messages the agent already took; the dequeue key cannot reach them. */
	readonly sent = signal(0);
	/** The `app.message.dequeue` key. */
	readonly dequeueKey = signal("alt+up");
	/** The Edit control (natively): the dequeue key's handler. */
	onEdit: (() => void) | undefined;
}

/** See the module docs. */
export function QueuedMessages(props: { readonly model: QueueModel }): JSXNode {
	const model = props.model;
	return () => {
		const groups = model.groups().filter(group => group.messages.length > 0);
		if (groups.length === 0) return undefined;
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
				term={{ groups, key, sent: model.sent() }}
				onAction={act => {
					if (act === "queue.edit") model.onEdit?.();
				}}
			>
				{pills}
			</col>
		);
	};
}

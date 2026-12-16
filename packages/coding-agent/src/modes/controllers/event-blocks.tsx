/** @jsxImportSource @oh-my-pi/pi-tui */
/** Transcript blocks the event controller mounts for session events (recap, usage row). */
import { type JSXNode, read } from "@oh-my-pi/pi-tui";
import type { TranscriptBlock } from "../../ui/shell";
import type { AssistantView } from "../types";
import type { ReplayTarget } from "../utils/ui-helpers";
import type { TurnUsageSummary, TurnUsageTarget } from "../view-model/overlays/usage-row";
import { UsageRow, type UsageRowProps } from "../../ui/overlays/panels/usage-row";
import { Recap } from "../../ui/transcript/messages/notices";

const usageInputs = Symbol("transcript.usageInputs");

interface UsageBlock extends TranscriptBlock {
	[usageInputs]?: UsageRowProps;
}

/** Present a row fully described by a scalar key, keeping an identical parked row during repair. */
export function presentKeyedRow(host: Pick<ReplayTarget, "present" | "shell">, key: string, draw: () => JSXNode): void {
	const transcript = host.shell.transcript;
	if (transcript.reuse(key, () => true)) return;
	const block = host.present(draw);
	transcript.remember(block, () => key);
}

/** Mount or retain a usage row. A late step caption changes only the row recording that particular request. */
export function presentUsageRow(host: Pick<ReplayTarget, "present" | "shell">, props: UsageRowProps): void {
	const key = `usage:${props.timestamp ?? ""}`;
	const transcript = host.shell.transcript;
	const same = (block: UsageBlock) => {
		const old = block[usageInputs];
		return (
			old !== undefined &&
			old.durationMs === props.durationMs &&
			old.ttftMs === props.ttftMs &&
			old.turnElapsedMs === props.turnElapsedMs &&
			read(old.summary) === read(props.summary) &&
			Bun.deepEquals(old.usage, props.usage)
		);
	};
	if (transcript.reuse(key, same)) return;
	const block: UsageBlock = host.present(() => (
		<col>
			<UsageRow {...props} />
		</col>
	));
	block[usageInputs] = props;
	transcript.remember(block, () => key);
}

/**
 * Show a turn's late summary on `view` (a TTSR-rewound reply whose rerun never came). The reply is
 * settled by then and may already sit whole in scrollback, which a plain terminal cannot repaint:
 * the transcript redraws it, replaying history when it has rows there.
 */
export function turnUsageTarget(host: Pick<ReplayTarget, "shell">, view: AssistantView): TurnUsageTarget {
	return {
		turnUsage: {
			set: (summary: TurnUsageSummary | undefined) =>
				host.shell.transcript.redraw([view.block], () => {
					const changed = !Bun.deepEquals(view.turnUsage.peek(), summary);
					view.turnUsage.set(summary);
					return changed;
				}),
		},
	};
}

/** The idle recap line. */
export function recapBlock(recap: string): JSXNode {
	return <Recap recap={recap} />;
}

/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Fleet rows in the transcript:
 * - an unfolded agent's children (`omp.agent.tail`, `omp.agent.out`, `omp.agent.acts`),
 *   after its task card row's own;
 * - the thread actions of a job's tool card (`omp.job.acts`: Cancel or Re-run, Fold);
 * - a finished item's receipt (`omp.fleet.receipt`);
 * - a draft sent to an addressed agent (`omp.fleet.sent`: "You → UxDialogs: …").
 *
 * Buttons carry `<act>=<ref>`; nothing under them handles the act, so it reaches the
 * transcript's action handler, which routes it to the tray feed or the composer.
 */
import type { JSXNode, Reactive } from "@oh-my-pi/pi-tui";
import { formatElapsed, sanitizeText } from "@oh-my-pi/pi-utils";
import { formatCost } from "../../modes/view-model/overlays/agent-hub-renderer";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { TRAY_GLYPHS } from "../dock/tray";
import { ResultCard } from "../transcript/messages/result-card";
import type { AgentThread, FleetSentDetails, Receipt } from "./types";

/** A fleet row's button: `act` is `<act>=<ref>`. */
export interface FleetButton {
	readonly key: string;
	readonly text: string;
	readonly act: string;
	readonly variant?: "primary" | "quiet" | "danger";
	readonly keys?: readonly string[];
}

/** `buttons` as one `row` of small buttons with role `role`; nothing when there are none. */
export function FleetButtons(props: { readonly buttons: readonly FleetButton[]; readonly role: string }): JSXNode {
	return (
		props.buttons.length > 0 && (
			<row key={props.role} role={props.role} gap="xs" align="center">
				{props.buttons.map(button => (
					<button
						key={button.key}
						text={button.text}
						size="sm"
						variant={button.variant}
						keys={button.keys}
						actions={{ click: button.act }}
					/>
				))}
			</row>
		)
	);
}

/** Agent `id`'s thread actions: View (its own chat), Stop turn while it has one to stop, Kill, Fold (Esc). */
export function agentThreadButtons(id: string, stoppable: boolean): FleetButton[] {
	return [
		{ key: "view", text: "View", act: `tray.open=${id}`, variant: "primary" },
		...(stoppable ? [{ key: "stop", text: "Stop turn", act: `tray.stop=${id}` }] : []),
		{ key: "kill", text: "Kill", act: `tray.kill=${id}` },
		{ key: "fold", text: "Fold", act: `agent.fold=${id}`, variant: "quiet", keys: ["escape"] },
	];
}

/** An unfolded agent's children, after the row's own. */
export function AgentThreadNodes(props: { readonly id: string; readonly thread: AgentThread }): JSXNode {
	const { id, thread } = props;
	return [
		thread.tail.length > 0 && (
			<col key="thread-tail" role="omp.agent.tail">
				{thread.tail.map((event, index) => (
					<row key={String(index)} role="omp.agent.ev" state={event.state} gap="xs" align="center">
						<text key="tool" text={event.tool} wrap="none" />
						<text key="text" text={event.text} wrap="none" truncate="end" grow={1} shrink={1} />
						{event.age !== undefined && <elapsed key="age" age={event.age} format="short" />}
					</row>
				))}
			</col>
		),
		thread.out.length > 0 && (
			<col key="thread-out" role="omp.agent.out">
				{thread.out.map((line, index) => (
					<text key={String(index)} text={line} wrap="none" truncate="end" />
				))}
			</col>
		),
		<FleetButtons buttons={agentThreadButtons(id, thread.stoppable)} role="omp.agent.acts" />,
	];
}

/** A job tool card's thread actions: Cancel while it runs, else Re-run; then Fold (Esc). */
export function jobThreadButtons(id: string, live: boolean): FleetButton[] {
	return [
		live
			? { key: "stop", text: "Cancel", act: `tray.stop=${id}` }
			: { key: "retry", text: "Re-run", act: `tray.retry=${id}`, variant: "primary" },
		{ key: "fold", text: "Fold", act: `agent.fold=${id}`, variant: "quiet", keys: ["escape"] },
	];
}

const RECEIPT_VERBS: Readonly<Record<Receipt["status"], string>> = {
	done: "finished",
	failed: "failed",
	stopped: "stopped",
};

/** Longest line a receipt carries; the host ellipsizes it to its width anyway. */
const RECEIPT_LINE_MAX = 240;

/** `text` as a receipt's line: whitespace runs as one space, capped at {@link RECEIPT_LINE_MAX}. */
export function receiptLine(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > RECEIPT_LINE_MAX ? `${line.slice(0, RECEIPT_LINE_MAX - 1)}…` : line;
}

/** What a receipt's head adds after the verb (`+184 −41`, `12m 05s`, `exit 1`, `$0.58`); none when nothing is known. */
function receiptFacts(details: Receipt): string[] {
	const parts: string[] = [];
	if (details.added || details.removed) parts.push(`+${details.added ?? 0} −${details.removed ?? 0}`);
	if (details.durationMs !== undefined && details.durationMs > 0) parts.push(formatElapsed(details.durationMs));
	if (details.exitCode) parts.push(`exit ${details.exitCode}`);
	if (details.cost !== undefined && details.cost > 0) parts.push(formatCost(details.cost));
	return parts;
}

/** `+184 −41 · 12m 05s · exit 1 · $0.58`: what a receipt's head adds after the verb; empty when nothing is known. */
export function receiptMeta(details: Receipt): string {
	return receiptFacts(details).join(" · ");
}

/** The receipt's one-line text: what the terminal and a copy read. */
export function receiptText(details: Receipt): string {
	const meta = receiptMeta(details);
	const head = `${TRAY_GLYPHS[details.status]} ${details.name} ${RECEIPT_VERBS[details.status]}${meta ? ` · ${meta}` : ""}`;
	return details.summary ? `${head}\n${details.summary}` : head;
}

/**
 * A finished background agent's or job's receipt: Show (an agent's chat, a job's tool card) and,
 * once it failed, Retry (Re-run for a job). An agent's outcome is its result card (`ResultCard`:
 * name, status, model, run time; the receipt's summary line, its whole report behind the fold).
 */
export function FleetReceipt(props: {
	readonly details: Receipt;
	/** The transcript-wide expansion an agent's result card follows (default folded). */
	readonly expanded?: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const details = props.details;
	const meta = receiptMeta(details);
	const job = details.kind === "job";
	const buttons: FleetButton[] = [
		{ key: "show", text: "Show", act: `${job ? "tray.thread" : "tray.open"}=${details.ref}` },
	];
	if (details.status === "failed") {
		const text = job ? "Re-run" : "Retry";
		buttons.push({ key: "retry", text, act: `tray.retry=${details.ref}`, variant: "primary" });
	}
	return (
		<col
			role="omp.fleet.receipt"
			propRef={details.ref}
			status={details.status}
			gap="xs"
			aria={receiptText(details).replace("\n", ", ")}
		>
			{job ? (
				[
					<row key="head" role="omp.fleet.receipt.head" gap="xs" align="baseline">
						<text key="glyph" role="omp.fleet.receipt.glyph" text={TRAY_GLYPHS[details.status]} wrap="none" />
						<text key="name" role="omp.fleet.receipt.name" text={details.name} wrap="none" />
						<text key="verb" role="omp.fleet.receipt.verb" text={RECEIPT_VERBS[details.status]} wrap="none" />
						{meta !== "" && (
							<text key="meta" role="omp.fleet.receipt.meta" spans={[{ s: "dim", t: meta }]} wrap="none" />
						)}
					</row>,
					details.summary !== "" && (
						<text key="line" role="omp.fleet.receipt.line" text={details.summary} wrap="none" />
					),
				]
			) : (
				<ResultCard
					name={details.name}
					status={details.status}
					facts={details.model ? [sanitizeText(details.model), ...receiptFacts(details)] : receiptFacts(details)}
					summary={details.summary}
					report={details.report ?? ""}
					expanded={props.expanded ?? false}
					{...(props.onToggle ? { onToggle: props.onToggle } : {})}
					obfuscator={props.obfuscator}
				/>
			)}
			<FleetButtons buttons={buttons} role="omp.fleet.receipt.acts" />
		</col>
	);
}

/** A draft sent to an addressed agent. */
export function FleetSent(props: { readonly details: FleetSentDetails }): JSXNode {
	const { ref, text } = props.details;
	return (
		<row role="omp.fleet.sent" propRef={ref} gap="xs" align="baseline">
			<text key="to" role="omp.fleet.sent.to" spans={[{ s: "dim", t: `You → ${ref}:` }]} wrap="none" />
			<text key="text" text={text} wrap="word" grow={1} shrink={1} />
		</row>
	);
}

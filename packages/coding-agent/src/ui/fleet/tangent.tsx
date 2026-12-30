/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A tangent's card (`omp.tan.note`, Tern only): a `/tan` agent in Main's transcript, built after
 * the `/btw` note. Its head is `tan`, the tangent's name, then what it was asked and its clock
 * while it runs, the receipt's facts once it settled (`✓ finished · 3m · 32K tok · $0.83`). Under
 * it, while it runs, one live line (the call in flight) or the last lines it thinks or writes; once
 * it settled, its report in full. Folded, one line. A `/tan` dispatch shows its card at once: until
 * the small model names the agent, pulsing dots stand for the name and the card takes no acts.
 *
 * A click on the head points the composer at the tangent (`tan.focus=<id>`), and the card the
 * composer talks to rings; every control sends `tan.<verb>=<id>` (`modes/tangents` runs them).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { reportLine } from "../../utils/render-utils";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { TRAY_GLYPHS } from "../dock/tray";
import { providerDisplayText, providerMarkdown } from "../transcript/provider-text";

/** Where a tangent stands: under way, or how its run ended. */
export type TanStatus = "running" | "done" | "failed" | "stopped";

/** What a tangent's card shows under its head. */
export type TanBody =
	/** A call in flight or being written: its tool, its intent or arguments, its age once it ran 5s. */
	| { readonly kind: "call"; readonly tool: string; readonly text: string; readonly age?: number }
	/** Between calls: the tail of what it thinks or writes. */
	| { readonly kind: "stream"; readonly phase: "thinking" | "writing"; readonly text: string }
	/** Under way with nothing to show: starting, or waiting on its own work. */
	| { readonly kind: "idle"; readonly text: string }
	/** Settled: its report, or why it failed; empty when it said nothing. */
	| { readonly kind: "report"; readonly text: string };

/** One tangent's card. */
export interface TanCard {
	/** The card's node key: its agent id, or the key its `/tan` dispatch drew it under while naming. */
	readonly key: string;
	/** The tangent's agent id; absent while its dispatch names it. */
	readonly id?: string;
	readonly status: TanStatus;
	/** What it was asked, on one line. */
	readonly work: string;
	/** Running: how long its run has taken when sent, in ms (Tern clocks it on). */
	readonly age?: number;
	/** Settled: the receipt's facts (`3m · 32K tok · $0.83`). */
	readonly meta?: string;
	readonly body: TanBody;
	readonly folded: boolean;
	/** The composer talks to it. */
	readonly focused: boolean;
}

/** What a settled card in the transcript reads of the tangents (`MessageFaceEnv.tangents`). */
export interface TangentView {
	/** The tangent the composer talks to (reactive). */
	focused(): string | undefined;
	/** Run a card's act (`tan.focus`, `tan.open`, …) on tangent `id`. */
	act(act: string, id: string): void;
	/** Copy a settled card's report. */
	copy(text: string): void;
}

const VERBS: Readonly<Record<Exclude<TanStatus, "running">, string>> = {
	done: "finished",
	failed: "failed",
	stopped: "stopped",
};

const TONES: Readonly<Record<Exclude<TanStatus, "running">, string>> = {
	done: "success",
	failed: "error",
	stopped: "warning",
};

const PULSE: readonly TspSpan[] = [{ s: "accent", t: "●", fx: "pulse" }];

const PHASES: Readonly<Record<"thinking" | "writing", string>> = { thinking: "Thinking", writing: "Writing" };

/** The tag and the name every face of a card leads with; the tag alone while the agent is named. */
function tagSpans(id: string | undefined): TspSpan[] {
	const tag: TspSpan = { s: "accent", t: "tan" };
	return id === undefined ? [tag] : [tag, { t: "  " }, { s: "strong", t: id }];
}

/** A settled card's state as its head and folded line word it: `✓ finished`. */
function verbSpan(status: Exclude<TanStatus, "running">): TspSpan {
	return { s: TONES[status], t: `${TRAY_GLYPHS[status]} ${VERBS[status]}` };
}

/** The folded line after the tag and the name: the live line, or the outcome. */
function foldedSpans(card: TanCard, obfuscator: SecretObfuscator | undefined): TspSpan[] {
	const { body } = card;
	switch (body.kind) {
		case "call":
			return [{ t: body.tool }, { t: " " }, { s: "dim", t: body.text }];
		case "stream":
			return [{ s: "dim", t: `${PHASES[body.phase]}…` }];
		case "idle":
			return [{ s: "dim", t: body.text }];
		case "report": {
			if (card.status === "running") return [];
			const outcome = reportLine(providerDisplayText(body.text, obfuscator).split("\n"));
			return [verbSpan(card.status), ...(outcome ? [{ t: " " }, { s: "dim", t: outcome }] : [])];
		}
	}
}

/** The live line's pulse. */
function Pulse(): JSXNode {
	return <text key="pulse" role="omp.tan.note.pulse" spans={PULSE} wrap="none" />;
}

/** Under the head: the live line while it runs, the report and its buttons once it settled. */
function TanNoteBody(props: {
	readonly card: TanCard;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const { id, status, body } = props.card;
	switch (body.kind) {
		case "call":
			return (
				<row key="live" role="omp.tan.note.call" align="center" gap="sm">
					<Pulse />
					<text key="tool" role="omp.tan.note.call.tool" text={body.tool} wrap="none" />
					<text
						key="detail"
						role="omp.tan.note.call.detail"
						spans={[{ s: "dim", t: body.text }]}
						wrap="none"
						truncate="end"
						grow={1}
						shrink={1}
					/>
					{body.age !== undefined && <elapsed key="age" age={body.age} format="short" />}
				</row>
			);
		case "stream":
			return (
				<col key="live" role="omp.tan.note.stream" gap="xs">
					<row key="phase" role="omp.tan.note.phase" align="center" gap="sm">
						<Pulse />
						<text key="label" text={PHASES[body.phase]} wrap="none" />
					</row>
					{/* The window shows the tail's last lines: it anchors the text at its bottom and clips the rest. */}
					<col key="window" role="omp.tan.note.window">
						<text key="tail" role="omp.tan.note.tail" text={body.text} wrap="word" />
					</col>
				</col>
			);
		case "idle":
			return (
				<row key="live" role="omp.tan.note.call" align="center" gap="sm">
					<Pulse />
					<text key="detail" role="omp.tan.note.call.detail" spans={[{ s: "dim", t: body.text }]} wrap="none" />
				</row>
			);
		case "report": {
			const failed = status === "failed";
			return [
				body.text !== "" &&
					(failed ? (
						<text
							key="report"
							role="omp.tan.note.error"
							wrap="word"
							spans={[{ s: "error", t: providerDisplayText(body.text, props.obfuscator?.()) }]}
						/>
					) : (
						<md key="report" role="omp.tan.note.report" {...providerMarkdown(body.text, props.obfuscator?.())} />
					)),
				<row key="acts" role="omp.tan.note.acts" align="center" gap="xs">
					<button key="open" text="Open chat" size="sm" actions={{ click: `tan.open=${id}` }} />
					{body.text !== "" && !failed && (
						<button key="copy" text="Copy" size="sm" actions={{ click: `tan.copy=${id}` }} />
					)}
					{failed && (
						<button key="retry" text="Retry" size="sm" variant="primary" actions={{ click: `tan.retry=${id}` }} />
					)}
				</row>,
			];
		}
	}
}

/** See the module docs. */
export function TanNote(props: {
	readonly card: TanCard;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const { card } = props;
	const { id } = card;
	const running = card.status === "running";
	if (card.folded) {
		return (
			<row
				key={card.key}
				role="omp.tan.note.folded"
				status={card.status}
				align="center"
				gap="sm"
				title="Show this tangent"
				actions={{ click: `tan.expand=${id}` }}
			>
				<icon key="chev" name="chev-r" />
				<text
					key="line"
					role="omp.tan.note.line"
					lines={1}
					truncate="end"
					spans={[...tagSpans(id), { t: "  " }, ...foldedSpans(card, props.obfuscator?.())]}
				/>
				{running && <spinner key="spinner" />}
			</row>
		);
	}
	const tool = (key: string, name: string, title: string) => (
		<icon key={key} role="omp.tan.note.tool" name={name} title={title} actions={{ click: `tan.${key}=${id}` }} />
	);
	const status = card.status;
	return (
		<col
			key={card.key}
			role={card.focused ? "omp.tan.note.active" : "omp.tan.note"}
			status={status}
			gap="sm"
			actions={card.focused ? { outside: `tan.blur=${id}` } : {}}
		>
			<row
				key="head"
				role="omp.tan.note.head"
				align="center"
				gap="sm"
				title={id === undefined ? undefined : card.focused ? "Back to Main" : `Message ${id}`}
				actions={id === undefined ? {} : { click: `tan.focus=${id}` }}
			>
				<text key="name" role="omp.tan.note.name" spans={tagSpans(id)} wrap="none" />
				{id === undefined && <spinner key="naming" role="omp.tan.note.naming" style="dots" />}
				{status === "running" ? (
					<text
						key="work"
						role="omp.tan.note.work"
						spans={[{ s: "dim", t: card.work }]}
						wrap="none"
						truncate="end"
						grow={1}
						shrink={1}
					/>
				) : (
					<text
						key="facts"
						role="omp.tan.note.facts"
						spans={[verbSpan(status), ...(card.meta ? [{ s: "dim", t: ` · ${card.meta}` }] : [])]}
						wrap="none"
						truncate="end"
						grow={1}
						shrink={1}
					/>
				)}
				{running && card.age !== undefined && <elapsed key="clock" age={card.age} format="short" />}
				{id !== undefined && (
					<row key="tools" role="omp.tan.note.tools" align="center" gap="xs">
						{running && tool("open", "open", "Open its chat")}
						{running && tool("stop", "stop", "Stop it")}
						{tool("fold", "x", "Fold to one line")}
					</row>
				)}
			</row>
			<TanNoteBody card={card} obfuscator={props.obfuscator} />
		</col>
	);
}

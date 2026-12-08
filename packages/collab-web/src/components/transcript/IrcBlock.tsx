/**
 * IRC cards for agent-to-agent traffic in the collab transcript, mirroring the
 * TUI's `IrcMessageCard` (`packages/coding-agent/src/ui/tools/irc.tsx`): a
 * `IRC ← Anna` / `IRC Anna → Ben` / `Pool p → w` head over the message body.
 *
 * The cards read `details`, never `content`: an `irc:incoming` record's
 * content is the model-facing `<irc>` envelope with reply instructions.
 */
import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";
import { isRecord, str } from "../../tool-render/util";
import { Markdown } from "./Markdown";

/** One IRC message as a card shows it. */
export interface IrcCard {
	kind: "incoming" | "autoreply" | "relay" | "workpool";
	from?: string;
	to?: string;
	body?: string;
	replyTo?: string;
	pool?: string;
	mode?: string;
}

const IRC_KINDS: Readonly<Record<string, IrcCard["kind"]>> = {
	"irc:incoming": "incoming",
	"irc:autoreply": "autoreply",
	"irc:relay": "relay",
	"irc:workpool": "workpool",
};

/** The card of an `irc:*` custom message; undefined for other custom types. */
export function ircCard(customType: string, details: unknown): IrcCard | undefined {
	const kind = IRC_KINDS[customType];
	if (!kind) return undefined;
	const d = isRecord(details) ? details : {};
	return {
		kind,
		from: str(d.fromLabel) || str(d.from) || undefined,
		to: str(d.to) ?? undefined,
		body: str(kind === "incoming" ? d.message : d.body) ?? undefined,
		replyTo: str(d.replyTo) ?? undefined,
		pool: str(d.pool) ?? undefined,
		mode: str(d.mode) ?? undefined,
	};
}

function ircTitle(card: IrcCard): string {
	const from = card.from?.trim() || "?";
	const to = card.to?.trim() || "?";
	switch (card.kind) {
		case "incoming":
			return `IRC ← ${from}`;
		case "autoreply":
			return `IRC → ${to}`;
		case "workpool":
			return `Pool ${card.pool?.trim() || "?"} → ${to}`;
		case "relay":
			return `IRC ${from} → ${to}`;
	}
}

/** An IRC message: head with sender/recipient, Markdown body that collapses on click. */
export function IrcBlock({ card }: { card: IrcCard }): ReactNode {
	const [open, setOpen] = useState(true);
	const body = card.body?.trim() ? card.body : undefined;
	const tags: string[] = [];
	if (card.kind === "autoreply") tags.push("auto");
	if (card.kind === "workpool" && card.mode) tags.push(card.mode);
	if (card.replyTo) tags.push("reply");
	const head = (
		<>
			<span className="tr-irc-title">{ircTitle(card)}</span>
			{tags.map(tag => (
				<span key={tag} className="tr-irc-tag">
					{tag}
				</span>
			))}
		</>
	);
	return (
		<div className="tr-irc">
			{body ? (
				<button type="button" className="tr-irc-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
					<ChevronRight size={11} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
					{head}
				</button>
			) : (
				<div className="tr-irc-head">{head}</div>
			)}
			{body && open && <Markdown text={body} />}
		</div>
	);
}

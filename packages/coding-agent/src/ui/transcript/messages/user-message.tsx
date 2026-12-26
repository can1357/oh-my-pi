/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The user's turn: a head-less user-toned card holding the prompt as
 * Markdown under its attached images (the terminal draws the images under
 * the bubble, where it draws images at all; `terminal.showImages` hides them).
 *
 * - Composer tokens stay chips (`📷 #1`, `⬢ model`, `✦ skill`): `md` marks
 *   natively, composer colors in the terminal.
 * - With a host that handles transcript actions, a quiet tools row offers
 *   Copy and Edit (and the time sent); a phone's long press lists the
 *   turn's actions.
 * - The live-steering marker and the agent's reaction are badges at the
 *   bottom-right natively; the terminal draws them in the bubble's top
 *   padding row (`*` left, the emoji right).
 * - Synthetic (agent-attributed) input is muted and flat.
 *
 * Terminal look: `omp.user` (`src/ui/styles/messages/user.ts`).
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { For, type JSXNode, pinnedNativeFeature, nativeSupports, type Reactive, read, Show } from "@oh-my-pi/pi-tui";
import { formatBytes } from "@oh-my-pi/pi-utils";
import type { RichTextAtom, RichTextPart, TspSpan } from "@oh-my-pi/pi-wire";
import {
	expandUnwrappedPastes,
	type RichTextTermChip,
	richTextToMarkdownView,
	richTextToPlainCopy,
} from "../../../atoms";
import { buildAtomHovercard } from "../atom-hovercard";
import { hostZone } from "../../../utils/host-time";
import { magicKeywordRanges } from "../../../session/magic-keywords";
import type { GlowingKeyword } from "../../composer/magic-keywords";
import type { FleetView } from "../../fleet/types";
import { cardExpansion } from "../expansion";
import { attachmentLinks } from "../image-links";
import { ImageNode, type ImagePart } from "./image";
import { turnHoldEntries } from "./turn-actions";

/** A sent prompt as its bubble's controls act on it (Copy copies its images too). */
export interface SentPrompt {
	/** Safe, human-readable clipboard fallback. */
	readonly text: string;
	readonly richText: readonly RichTextPart[];
	/** Its attachments, positional against its image and video atoms. */
	readonly images: readonly ImageContent[];
	/** When it was sent (ms). */
	readonly timestamp: number;
}

/** What a user bubble shows. */
export interface UserMessageModel {
	readonly richText: readonly RichTextPart[];
	/**
	 * Attached images in chip order (`#1` first); only `image/*` ones show as thumbnails, and a video's
	 * contact sheet gives way to a player where the host shows `media`.
	 */
	readonly images?: readonly ImagePart[];
	/** Files of the attachments by chip number − 1 (chips and thumbnails open them). */
	readonly imageLinks?: readonly (string | undefined)[];
	/** Whether thumbnails link to their files (the host's link policy). */
	readonly linkImages?: Reactive<boolean>;
	/** Whether attached images show as pictures (`terminal.showImages`); shown when absent. */
	readonly showImages?: Reactive<boolean>;
	/** Files of attached recordings in chip order; a host that shows `media` plays them in the bubble. */
	readonly audioFiles?: readonly (string | undefined)[];
	/** Agent-attributed input: muted, flat prose, no controls. */
	readonly synthetic?: boolean;
	/** Delivered into the response that was streaming. */
	readonly liveSteered?: boolean;
	/** Magic keywords that glow in the prompt (the enabled ones); none when absent. */
	readonly magicKeywords?: Reactive<readonly GlowingKeyword[]>;
	/** When the message was sent (ms). */
	readonly timestamp?: number;
	/** The terminal's clock (`hour12`); the locale default when undefined. */
	readonly hour12?: Reactive<boolean | undefined>;
	/** The agent's emoji reaction to this prompt. */
	readonly reaction?: Reactive<string | undefined>;
	/** Whether a host handles transcript actions (controls are only shown when one does). */
	readonly actions?: Reactive<boolean>;
	/** Whether the terminal may mark this prompt (OSC 133) when it enters scrollback. */
	readonly promptZones?: Reactive<boolean>;
	/** The message identity, shared by new views of the same prompt after a transcript rebuild. */
	readonly promptZoneKey?: object;
	/** Copy (`copy-message`), Edit & resend (`edit-turn`) and turn hold-menu actions. */
	readonly onAction?: (act: string) => void;
	/** The session's fleet: agent chips show their state and open their thread. */
	readonly fleet?: FleetView;
}

/** The time sent on the host's clock, with its zone, where the terminal cannot draw it in the viewer's. */
function timeOf(at: number, hour12: boolean | undefined): { short: string; full: string } {
	const date = new Date(at);
	const zone = hostZone(at);
	return {
		short: `${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12 })} ${zone}`,
		full: `${date.toLocaleString([], { hour12 })} ${zone}`,
	};
}

/** The tools row: Copy, Edit & resend (rewinds to before the prompt and puts it in the composer) and the time sent. */
function UserTools(props: { model: UserMessageModel }): JSXNode {
	const { model } = props;
	const ago = pinnedNativeFeature("ago");
	return (
		<row key="tools" gap="xs" align="center" role="omp.user.tools">
			<icon
				key="copy"
				name="copy"
				role="omp.user.tool"
				title="Copy message"
				aria="Copy message"
				actions={{ click: "copy-message" }}
			/>
			<icon
				key="edit"
				name="edit"
				role="omp.user.tool"
				title="Edit & resend: rewind to before this message and put it in the composer"
				aria="Edit & resend"
				actions={{ click: "edit-turn" }}
			/>
			{model.timestamp !== undefined && [
				<text key="dot" text="·" />,
				() =>
					ago() ? (
						<elapsed key="ago" role="omp.user.time" at={model.timestamp} format="ago" />
					) : (
						<text
							role="omp.user.time"
							spans={() => [
								{
									t: timeOf(model.timestamp!, read(model.hour12)).short,
									s: "dim mono",
								},
							]}
							title={() => timeOf(model.timestamp!, read(model.hour12)).full}
						/>
					),
			]}
		</row>
	);
}

/** The first Markdown heading's text, else `Synthetic input`. */
function syntheticLabel(text: string): string {
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const heading = /^#{1,6}\s+(.*)$/.exec(line);
		return heading?.[1]?.trim() || "Synthetic input";
	}
	return "Synthetic input";
}

/** `<label> · <size> · <n> lines` of a synthetic input. */
export function syntheticSummary(text: string): string {
	const lines = text === "" ? 0 : text.split("\n").length;
	return `${syntheticLabel(text)} · ${formatBytes(Buffer.byteLength(text, "utf-8"))} · ${lines} line${lines === 1 ? "" : "s"}`;
}

/**
 * A collapsed synthetic (agent-attributed) input in a replayed transcript,
 * such as the advisor's `Session update` dumps: a muted collapsible card
 * whose head is a one-line summary; the (possibly huge) body is only built
 * while expanded.
 */
export function SyntheticMessage(props: {
	richText: readonly RichTextPart[];
	imageLinks?: readonly (string | undefined)[];
	expanded: Reactive<boolean>;
	onToggle?: (expanded: boolean) => void;
}): JSXNode {
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	const richText = attachmentLinks(props.richText, props.imageLinks);
	return (
		<card
			role="omp.user.synthetic"
			tone="muted"
			head={[{ t: syntheticSummary(richTextToPlainCopy(richText)), s: "dim" }]}
			collapsible
			collapsed={() => !expanded()}
			onToggle={toggle}
		>
			<Show when={expanded}>
				{() => {
					const display = richTextToMarkdownView(richText);
					return (
						<md text={display.text} marks={display.marks} term={{ synthetic: true, chips: display.termChips }} />
					);
				}}
			</Show>
		</card>
	);
}

/**
 * A prompt's native marks: `chipMarks` plus an accent shimmer mark on each glowing keyword in its
 * prose (a coinciding atom label isn't a keyword); undefined when there are none. Shared by the user
 * bubble and the skill card's draft.
 */
export function keywordMarks(
	display: { readonly text: string; readonly termChips: readonly RichTextTermChip[] },
	chipMarks: readonly TspSpan[],
	keywords: readonly GlowingKeyword[],
): readonly TspSpan[] | undefined {
	if (keywords.length === 0) return chipMarks.length ? chipMarks : undefined;
	let spans: TspSpan[] | undefined;
	const words = keywords.map(keyword => keyword.word);
	for (const { from, to, word } of magicKeywordRanges(display.text, words)) {
		if (!display.termChips.some(chip => from < chip.to && to > chip.from)) {
			(spans ??= [...chipMarks]).push({ t: word, from, to, s: "accent", fx: "shimmer" });
		}
	}
	if (!spans) return chipMarks.length ? chipMarks : undefined;
	return spans.sort((a, b) => (a.from ?? 0) - (b.from ?? 0));
}

/** A user prompt bubble. */
export function UserMessage(props: { model: UserMessageModel }): JSXNode {
	const { model } = props;
	const synthetic = model.synthetic === true;
	const richText = expandUnwrappedPastes(attachmentLinks(model.richText, model.imageLinks));
	const fleet = model.fleet;
	const fleetStatus =
		fleet && richText.some(part => typeof part === "object" && part.type === "mention" && part.agent)
			? (id: string) => fleet.status(id)
			: undefined;
	const hovercard = (atom: RichTextAtom) =>
		buildAtomHovercard(atom, {
			image:
				atom.type === "image" || atom.type === "video"
					? model.images?.[atom.n - 1]
						? {
								type: "image",
								data: model.images[atom.n - 1]!.data,
								mimeType: model.images[atom.n - 1]!.mimeType,
							}
						: undefined
					: undefined,
			sourcePath:
				atom.type === "image" || atom.type === "video" ? (atom.link ?? model.imageLinks?.[atom.n - 1]) : undefined,
		});
	const display = richTextToMarkdownView(richText, { hovercard });
	const keywords = (): readonly GlowingKeyword[] => (synthetic ? [] : (read(model.magicKeywords) ?? []));
	const marks = (): readonly TspSpan[] | undefined =>
		keywordMarks(
			display,
			fleetStatus ? richTextToMarkdownView(richText, { fleetStatus, hovercard }).marks : display.marks,
			keywords(),
		);
	const actions = (): boolean => !synthetic && read(model.actions) === true;
	const media = !synthetic && nativeSupports("media");
	// A video the host can play takes its contact sheet's place: the file its chip was attached from.
	const videoFiles = new Map<number, string>();
	if (media) {
		for (const part of model.richText) {
			if (typeof part !== "string" && part.type === "video" && part.link) videoFiles.set(part.n, part.link);
		}
	}
	const pictures = synthetic
		? []
		: (model.images ?? []).flatMap((image, i) => {
				const video = videoFiles.get(i + 1);
				return video || image.mimeType.startsWith("image/") ? [{ image, i, video }] : [];
			});
	const players = media ? (model.audioFiles ?? []).flatMap((path, i) => (path ? [{ path, i }] : [])) : [];
	const badges = (): { text: string; steered: boolean }[] => {
		const out: { text: string; steered: boolean }[] = [];
		if (model.liveSteered) out.push({ text: "steered", steered: true });
		const reaction = read(model.reaction);
		if (reaction !== undefined) out.push({ text: reaction, steered: false });
		return out;
	};
	return (
		<card
			role={synthetic ? "omp.user.synthetic" : "omp.user"}
			tone={synthetic ? "muted" : "user"}
			actions={() =>
				actions() && model.timestamp !== undefined
					? {
							hold: turnHoldEntries("user", {
								id: "copy-message",
								label: "Copy message",
								icon: "copy",
							}),
						}
					: undefined
			}
			term={() => ({
				zones: read(model.promptZones) !== false,
				zoneKey: model.promptZoneKey,
				steered: model.liveSteered === true,
				reaction: read(model.reaction),
			})}
			onAction={(act, event) => {
				// An agent chip in the prompt: open that item.
				if (act === "fleet.thread") {
					if (event.value) fleet?.openMention(event.value);
				} else model.onAction?.(act);
			}}
		>
			<Show when={actions}>
				<UserTools model={model} />
			</Show>
			{pictures.length > 0 && (
				<Show when={() => read(model.showImages) !== false}>
					<row gap="sm" wrap align="start" role="omp.user.images">
						{pictures.map(({ image, i, video }) =>
							video ? (
								<media key={`vid#${i + 1}`} role="omp.user.video" path={video} />
							) : (
								<ImageNode
									image={image}
									nodeKey={`#${i + 1}`}
									alt={`#${i + 1}`}
									title={`#${i + 1}`}
									path={() => (read(model.linkImages) === true ? model.imageLinks?.[i] : undefined)}
								/>
							),
						)}
					</row>
				</Show>
			)}
			{players.length > 0 && (
				<row gap="sm" wrap align="start" role="omp.user.audios">
					{players.map(({ path, i }) => (
						<media key={`aud#${i + 1}`} role="omp.user.audio" path={path} />
					))}
				</row>
			)}
			<md
				text={display.text}
				marks={marks}
				term={() => ({ chips: display.termChips, synthetic, keywords: keywords() })}
			/>
			<Show when={() => badges().length > 0}>
				<row key="badges" gap="xs" justify="end" role="omp.user.badges">
					<For each={badges}>
						{badge =>
							badge.steered ? (
								<badge text="steered" tone="accent" title="Delivered into the response that was streaming" />
							) : (
								<badge text={badge.text} role="omp.reaction" />
							)
						}
					</For>
				</row>
			</Show>
		</card>
	);
}

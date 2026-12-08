/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Fullscreen scrollable viewer for a single transcript block ([View] quick action):
 * renders prose as Markdown or tool/command output as syntax-highlighted code with
 * keyboard & wheel scrolling plus one-click Copy and Close.
 */
import { type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import "../../styles/panels/block-viewer";
import type { BlockViewerScroll, BlockViewerTerm } from "../../styles/panels/block-viewer";
import { ActionButton } from "./common";

export interface BlockViewerProps {
	readonly title: string;
	readonly content: string;
	readonly format: "markdown" | "code";
	readonly language?: string;
	onCopy(): void;
	onClose(): void;
}

const COPIED_FEEDBACK_MS = 1500;

export function BlockViewer(props: BlockViewerProps): JSXNode {
	const scroll = signal<BlockViewerScroll>({ epoch: 0, anchor: "top", lines: 0, pages: 0 });
	const copied = signal(false);
	let copiedTimer: Timer | undefined;
	onCleanup(() => clearTimeout(copiedTimer));

	const scrollBy = (lines: number, pages = 0): void => {
		scroll.update(current => ({
			...current,
			lines: current.lines + lines,
			pages: current.pages + pages,
		}));
	};

	const jumpTo = (anchor: "top" | "bottom"): void => {
		scroll.update(current => ({ epoch: current.epoch + 1, anchor, lines: 0, pages: 0 }));
	};

	const triggerCopy = (): void => {
		props.onCopy();
		copied.set(true);
		clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => copied.set(false), COPIED_FEEDBACK_MS);
		copiedTimer.unref?.();
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (matchesSelectCancel(key) || key.id === "q") {
			props.onClose();
			return true;
		}
		if (key.id === "c") {
			triggerCopy();
			return true;
		}
		switch (selectKeyId(key)) {
			case "up":
			case "k":
				scrollBy(-1);
				return true;
			case "down":
			case "j":
				scrollBy(1);
				return true;
			case "pageUp":
				scrollBy(0, -1);
				return true;
			case "pageDown":
				scrollBy(0, 1);
				return true;
			case "home":
			case "g":
				jumpTo("top");
				return true;
			case "end":
			case "shift+g":
				jumpTo("bottom");
				return true;
			default:
				return true;
		}
	};

	const displayContent = stripControl(props.content);
	const term = (): BlockViewerTerm => ({
		title: props.title,
		scroll: scroll(),
		copied: copied(),
	});

	return (
		<col
			role="omp.blockViewer"
			gap="sm"
			term={term}
			onKey={onKey}
			onAction={(act, event) => {
				if (act === "close") props.onClose();
				else if (act === "copy") triggerCopy();
				else if (act === "scroll") scrollBy(Number(event.value) || 0);
			}}
		>
			<col key="body" grow={1}>
				{props.format === "markdown" ? (
					<md text={displayContent} />
				) : (
					<code text={displayContent} lang={props.language} wrap={true} />
				)}
			</col>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton id="copy" label={() => (copied() ? "Copied" : "Copy")} keys={["c"]} />
				<ActionButton id="close" label="Close" keys={["escape"]} />
			</row>
		</col>
	);
}

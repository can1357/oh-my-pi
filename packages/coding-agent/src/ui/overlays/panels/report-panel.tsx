/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A titled report (changelog, stats, diagnostics): a scrolling body and Close. Scroll keys move the body (natively
 * forwarded to its scroller); natively the surrounding sheet frames it and carries the title, so no role is sent.
 */
import { type Accessor, type JSXNode, nativeRendering, type ScrollRequest, signal, untrack } from "@oh-my-pi/pi-tui";
import "../../styles/panels/report-panel";
import type { ReportGeometry } from "../../styles/panels/report-panel";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { actionKeyId, cancelKbd } from "../../keys/hints";
import { bindingGlyph, keyTitle } from "../../styles/panels/common";
import { ActionButton } from "./common";

export interface ReportPanelProps {
	readonly title: string;
	readonly body: JSXNode;
	/** The close key as the hint names it (`Esc`, `Ctrl+C`). */
	readonly closeKey: string;
	/** Most rows the panel may take; absent: as tall as its body. */
	readonly maxRows?: Accessor<number | undefined>;
	/** The panel holds keyboard focus (hints then show key glyphs). */
	readonly focused?: Accessor<boolean>;
	onClose(): void;
}

/** Rows of the panel's chrome around its body (borders, blank rows, the hint). */
const REPORT_CHROME_ROWS = 5;

/** Per scroll key: the native request and the terminal's next offset from the current one and the page size. */
const SCROLL_KEYS: Readonly<Record<string, readonly [ScrollRequest["by"], (at: number, page: number) => number]>> = {
	pageDown: ["page-down", (at, page) => at + page],
	pageUp: ["page-up", (at, page) => at - page],
	down: ["line-down", at => at + 1],
	up: ["line-up", at => at - 1],
	end: ["end", () => Number.MAX_SAFE_INTEGER],
	home: ["start", () => 0],
};

export function ReportPanel(props: ReportPanelProps): JSXNode {
	const request = signal<ScrollRequest | undefined>(undefined);
	/** First body row shown. */
	const offset = signal(0);
	/** Unbounded until the first terminal paint; scrolling past the end must not bank rows an upward scroll pays back. */
	const geometry: ReportGeometry = { maxOffset: Number.POSITIVE_INFINITY };
	const scrollTo = (row: number): void => offset.set(Math.max(0, Math.min(row, geometry.maxOffset)));
	const scrollBy = (delta: number): void => scrollTo(untrack(offset) + delta);
	return (
		<col
			role={() => (nativeRendering() ? undefined : "omp.report")}
			gap="md"
			term={() => ({
				title: props.title,
				closeKey: props.focused?.() ? bindingGlyph("tui.select.cancel", "escape") : props.closeKey,
				offset: offset(),
				maxRows: props.maxRows?.(),
				geometry,
				scrollBy,
			})}
			onKey={key => {
				const scroll = SCROLL_KEYS[selectKeyId(key)];
				if (scroll) {
					const [by, target] = scroll;
					const viewport = Math.max(
						1,
						(untrack(() => props.maxRows?.()) ?? Number.POSITIVE_INFINITY) - REPORT_CHROME_ROWS,
					);
					scrollTo(target(untrack(offset), Math.max(1, viewport - 1)));
					request.set({ by, n: (untrack(request)?.n ?? 0) + 1 });
					return true;
				}
				if (!matchesSelectCancel(key)) return false;
				props.onClose();
				return true;
			}}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
		>
			<col key="body" role="omp.report.body" scroll={request}>
				{props.body}
			</col>
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton
					id="close"
					label="Close"
					title={`Close  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					keys={cancelKbd()}
				/>
			</row>
		</col>
	);
}

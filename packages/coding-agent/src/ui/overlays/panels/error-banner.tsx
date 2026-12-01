/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The error banner over the composer: the headline, `Details`/`Less` (unfold the whole message in place) when it
 * has more to show, `Dismiss` when dismissable, and recovery buttons. The terminal draws a red-ruled block.
 */
import { type JSXNode, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import "../../styles/panels/error-banner";
import { ActionButton } from "./common";

/** An explicit recovery choice offered without automatically retrying the turn. */
export interface ErrorBannerAction {
	readonly label: string;
	readonly run: () => void;
}

export interface ErrorBannerProps {
	/** The error text (may carry ANSI styling). */
	readonly message: string;
	readonly actions?: readonly ErrorBannerAction[];
	/** Absent: no Dismiss button. */
	readonly onDismiss?: () => void;
}

/** Headlines longer than this offer Details even on one line. */
const HEADLINE_MAX = 80;

/** Draws the error and its recovery choices without taking focus from the composer. */
export function ErrorBanner(props: ErrorBannerProps): JSXNode {
	const plain = replaceTabs(stripEscapes(props.message)).trim();
	const headline = plain.split("\n")[0] || "Error";
	const actions = props.actions;
	const expandable = !actions?.length && (plain !== headline || headline.length > HEADLINE_MAX);
	const expanded = signal(false);
	const banner = (
		<row
			role="omp.errorBanner"
			tone="error"
			gap="sm"
			align={() => (expanded() ? "start" : "center")}
			term={{ message: props.message }}
			onAction={act => {
				if (act === "details") expanded.set(!expanded());
				else if (act === "dismiss") props.onDismiss?.();
			}}
		>
			{() =>
				expanded() || actions?.length ? (
					<text grow={1} wrap="word" spans={[{ s: "error", t: plain }]} />
				) : (
					<text grow={1} lines={1} truncate="end" title={plain} spans={[{ s: "error", t: headline }]} />
				)
			}
			{expandable && <ActionButton id="details" label={() => (expanded() ? "Less" : "Details")} />}
			{props.onDismiss && <ActionButton id="dismiss" label="Dismiss" />}
		</row>
	);
	if (!actions?.length) return banner;
	const controls = actions.map(action => (
		<button
			key={action.label}
			text={action.label}
			actions={{ click: "run" }}
			onAction={act => {
				if (act === "run") action.run();
			}}
		/>
	));
	return (
		<col>
			{banner}
			{() =>
				nativeRendering() ? (
					<row gap="sm" wrap>
						{controls}
					</row>
				) : (
					<col>{controls}</col>
				)
			}
		</col>
	);
}

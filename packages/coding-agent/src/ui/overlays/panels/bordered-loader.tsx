/** @jsxImportSource @oh-my-pi/pi-tui */
/** A cancellable wait (sharing a session, signing in): spinner, message, `esc cancel` hint. */
import { type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import "../../styles/panels/bordered-loader";
import { Hints } from "./common";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { cancelKbd } from "../../keys/hints";

export interface BorderedLoaderProps {
	readonly message: Reactive<string>;
	/** Cancel the wait (escape or the native `cancel` action). */
	readonly onAbort?: () => void;
}

export function BorderedLoader(props: BorderedLoaderProps): JSXNode {
	return (
		<card
			role="omp.hook.loader"
			onKey={key => {
				if (!matchesSelectCancel(key) || !props.onAbort) return false;
				props.onAbort();
				return true;
			}}
			onAction={act => {
				if (act === "cancel") props.onAbort?.();
			}}
		>
			<row role="omp.loader" justify="between">
				<row align="baseline" gap="sm">
					<spinner style="braille" />
					<text key="message" spans={() => [{ s: "muted", t: read(props.message) }]} />
				</row>
			</row>
			<Hints hints={[{ keys: cancelKbd(), label: "cancel" }]} />
		</card>
	);
}

/** @jsxImportSource @oh-my-pi/pi-tui */
/** Transcript blocks the `/mcp` command controller mounts (OAuth prompt, connection spinner, test hint). */
import { type Accessor, type JSXNode, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { AnsiText } from "../../ui/transcript/ansi-text";
import { McpAuthorizationLink } from "../../ui/transcript/messages/mcp-auth";

const MANUAL_LOGIN_TIP = "Headless? Paste the redirect URL or code with /login <value>.";

/** Native text with a terminal-only inset. */
function Line(props: { readonly color: string; readonly text: string }): JSXNode {
	return <text role="omp.mcp.line" spans={[{ t: props.text, s: props.color }]} />;
}

/** The OAuth authorization prompt: what happens next, then the link to open or copy. */
export function mcpOAuthBlock(props: { url: string; launchUrl?: string; interruptKey: string }): JSXNode {
	return (
		<col>
			<Line color="accent" text="━━━ OAuth Authorization Required ━━━" />
			<spacer />
			<Line color="muted" text="Preparing browser authorization..." />
			<spacer />
			<Line
				color="muted"
				text={`Waiting for authorization... (Press ${props.interruptKey} to cancel, 5 minute timeout)`}
			/>
			<Line color="muted" text={MANUAL_LOGIN_TIP} />
			<spacer />
			<Line color="accent" text="━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━" />
			<spacer />
			<Line color="success" text="→ Attempting to open browser..." />
			<spacer />
			<Line color="muted" text="Alternative if browser did not open:" />
			<McpAuthorizationLink url={props.url} launchUrl={props.launchUrl} />
		</col>
	);
}

/** An OAuth progress note after a blank row. */
export function mcpNoteBlock(color: string, text: string): JSXNode {
	return (
		<col>
			<spacer />
			<Line color={color} text={text} />
		</col>
	);
}

/**
 * Spins beside the sanitized server name until `status` supplies the outcome text and tone.
 * The spinner's timer lives as long as the block's root.
 */
export function mcpConnectingBlock(safeName: string, status: Accessor<TspSpan | undefined>): JSXNode {
	const frame = signal(0);
	const timer = setInterval(() => {
		if (status() === undefined) frame.set(frame() + 1);
		else clearInterval(timer);
	}, 80);
	timer.unref?.();
	onCleanup(() => clearInterval(timer));
	const line = (): TspSpan => {
		const done = status();
		if (done !== undefined) return done;
		const frames = currentTheme().symbols.spinnerFrames;
		return { t: `${frames[frame() % frames.length] ?? "|"} Connecting to "${safeName}"...`, s: "muted" };
	};
	return (
		<col>
			<spacer />
			<text role="omp.mcp.line" spans={() => [line()]} />
		</col>
	);
}

/** The `/mcp test` hint between border rules; `text` (already styled) changes as the test settles. */
export function mcpTestHintBlock(text: Accessor<string>): JSXNode {
	return (
		<col>
			<rule key="top" />
			{() => <AnsiText text={text()} padX={1} padY={1} />}
			<rule key="bottom" />
		</col>
	);
}

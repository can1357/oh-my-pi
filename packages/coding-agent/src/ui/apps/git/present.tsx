/** @jsxImportSource @oh-my-pi/pi-tui */
/** Puts a review app (`omp git`, `/changes`) on a shell, with its `?` sheet over it while open. */
import { createRoot, effect, type JSXNode, runWithOwner, type UiNode } from "@oh-my-pi/pi-tui";
import { findNode } from "../../node-tree";
import type { OverlayHandle } from "../../shell/overlays";
import { type FullscreenScreen, type FullscreenShell, presentFullscreen } from "../fullscreen";
import { GitHelp, gitHelpSheet, type GitShortcutGroup } from "./help";
import type { ReviewAppModel } from "./review-model";

/** What {@link presentReviewApp} shows. */
export interface ReviewPresentation<A extends ReviewAppModel> {
	create(screen: FullscreenScreen): A;
	/** `onFocus`: a click into a text field asked for the keys. */
	view(app: A, onFocus: () => void): JSXNode;
	/** The shortcuts sheet's groups (default: the git app's). */
	readonly shortcuts?: readonly GitShortcutGroup[];
}

/** The app on `shell` until the user closes it. */
export function presentReviewApp<A extends ReviewAppModel>(
	shell: FullscreenShell,
	presentation: ReviewPresentation<A>,
): Promise<void> {
	return presentFullscreen(shell, screen => {
		const app = presentation.create(screen);
		let help: OverlayHandle | undefined;
		// The sidebar holds the keyboard focus: it lasts as long as the app and contains the text fields, so
		// Tern focuses the one being edited. The fields themselves are rebuilt on every edit.
		let keys: UiNode | null = null;
		const openHelp = (): OverlayHandle =>
			shell.overlays.show(
				() => (
					<overlay key="git-help" {...gitHelpSheet(shell.native(), screen.columns)}>
						<GitHelp groups={presentation.shortcuts} onClose={() => app.toggleHelp()} />
					</overlay>
				),
				{
					focus: root => root.children()[0] ?? root,
					mouse: "off",
					onClose: () => {
						help = undefined;
						if (app.helpOpen.peek()) app.toggleHelp();
					},
				},
			);
		// The sheet's root must outlive this effect's reruns: mount it unowned.
		const stopHelp = createRoot(dispose => {
			effect(() => {
				const open = app.helpOpen();
				runWithOwner(null, () => {
					if (open) help ??= openHelp();
					else help?.close();
				});
			});
			return dispose;
		});
		return {
			view: () => presentation.view(app, () => shell.focus(keys)),
			focus: root => (keys = findNode(root, node => node.key() === "side") ?? root),
			done: app.run(),
			mouse: "drag",
			dispose: () => {
				stopHelp();
				help?.close();
				app.dispose();
			},
		};
	});
}

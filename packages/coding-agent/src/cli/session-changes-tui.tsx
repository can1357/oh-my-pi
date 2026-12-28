/** @jsxImportSource @oh-my-pi/pi-tui */
import type { SessionChanges } from "../session/session-changes/types";
import type { FullscreenShell } from "../ui/apps/fullscreen";
import { presentReviewApp } from "../ui/apps/git";
import { CHANGES_SHORTCUTS, ChangesApp, ChangesAppModel } from "../ui/apps/session-changes";

/** The `/changes` view of `changes` on `shell`; resolves when the user closes it. */
export function presentSessionChanges(shell: FullscreenShell, changes: SessionChanges): Promise<void> {
	return presentReviewApp(shell, {
		create: screen => new ChangesAppModel(changes, { columns: screen.columns }),
		view: (app, onFocus) => <ChangesApp app={app} media={() => shell.native()} onFocus={onFocus} />,
		shortcuts: CHANGES_SHORTCUTS,
	});
}

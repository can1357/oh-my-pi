/**
 * omp Wrapped with its soundtrack: the presentation over the keygen chiptune, which stops when the
 * presentation closes, however it closes. Shared by `/wrapped`, the startup offer and `omp wrapped`.
 */
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { showWrapped, type WrappedShell } from "../ui/overlays/panels/wrapped";
import type { OverlayHandle } from "../ui/shell/overlays";
import { playKeygenMusic } from "./music";

/** Open `report`'s presentation with the music playing; `onClose` runs once it closes. */
export function playWrapped(shell: WrappedShell, report: WrappedReport, onClose?: () => void): OverlayHandle {
	const music = playKeygenMusic();
	return showWrapped(shell, report, {
		music,
		onClose: () => {
			music.stop();
			onClose?.();
		},
	});
}

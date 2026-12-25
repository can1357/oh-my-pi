import type { TutorDashboardHost, TutorDashboardResult } from "../../../modes/view-model/apps/tutor";
import { type FullscreenShell, presentFullscreen } from "../fullscreen";
import type { SheetAttributes } from "../../overlays/sheet";
import { TutorDashboard } from "./dashboard";
import { TutorDashboardModel } from "./model";

/** Tern's sheet: a large centered report card titled Tutor courses, which Tern already frames and pads. */
const TUTOR_SHEET: SheetAttributes = {
	role: "omp.overlay.report",
	size: "lg",
	anchor: "center",
	head: "Tutor courses",
};

export * from "./dashboard";
export * from "./model";

export async function presentTutorDashboard(
	shell: FullscreenShell,
	host: TutorDashboardHost,
): Promise<TutorDashboardResult> {
	return presentFullscreen(shell, ({ rows }) => {
		const done = Promise.withResolvers<TutorDashboardResult>();
		const model = new TutorDashboardModel(host, { rows, onClose: done.resolve });
		void model.load().catch(done.reject);
		return {
			view: () => TutorDashboard({ model }),
			sheet: TUTOR_SHEET,
			done: done.promise,
			mouse: "click",
			blockUnderlyingFocus: true,
		};
	});
}

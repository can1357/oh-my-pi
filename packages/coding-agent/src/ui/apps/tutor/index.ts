import type { TutorDashboardHost, TutorDashboardResult } from "../../../modes/view-model/apps/tutor";
import { type FullscreenShell, presentFullscreen } from "../fullscreen";
import { TutorDashboard } from "./dashboard";
import { TutorDashboardModel } from "./model";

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
		return { view: () => TutorDashboard({ model }), done: done.promise, mouse: "click" };
	});
}

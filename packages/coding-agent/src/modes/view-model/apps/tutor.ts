import type { TutorCourse } from "../../../tutor/course";

export interface TutorDashboardHost {
	list(): Promise<TutorCourse[]>;
	remove(id: string): Promise<void>;
	/** Course the session is tutoring now, if any. */
	readonly activeId?: string;
}

export type TutorDashboardResult = { action: "resume"; id: string } | undefined;

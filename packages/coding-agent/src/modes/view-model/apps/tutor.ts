import type { TutorCourse } from "../../../tutor/course";

export interface TutorDashboardHost {
	list(): Promise<TutorCourse[]>;
	remove(id: string): Promise<void>;
	/** Whether the conversation `course` was last taught in can still be opened (and is not this one). */
	hasConversation(course: TutorCourse): Promise<boolean>;
	/** Course the session is tutoring now, if any. */
	readonly activeId?: string;
}

/** `conversation`: reopen the session the course was last taught in, instead of starting from its progress here. */
export type TutorDashboardResult = { action: "resume"; id: string; conversation?: true } | undefined;

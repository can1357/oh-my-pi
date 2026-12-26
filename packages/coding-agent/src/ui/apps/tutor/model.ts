import { batch, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import type { TutorDashboardHost, TutorDashboardResult } from "../../../modes/view-model/apps/tutor";
import { renderAsciiBar } from "../../../modes/view-model/chrome/format";
import { courseComplete, courseProgress, TUTOR_MAX_LEVEL, type TutorCourse } from "../../../tutor/course";
import { shortenPath, TRUNCATE_LENGTHS } from "../../../utils/render-utils";

export const EMPTY = "No courses yet. Start one with /tutor <topic>.";
export const HINTS = "↑/↓ move · Enter resume · d delete · q close";
export const RESUME_HINTS = "Enter continue that conversation · n start fresh · Esc back";
export const label = (text: string): string =>
	truncate(sanitizeDisplaySingleLine(replaceTabs(text)), TRUNCATE_LENGTHS.LINE);
export function courseSummary(course: TutorCourse, activeId?: string): string {
	return [
		`${Math.round(courseProgress(course) * 100)}%`,
		courseComplete(course) && "done",
		course.id === activeId && "active",
		label(course.updated.slice(0, 10)),
	]
		.filter(Boolean)
		.join(" · ");
}
export function* detailLines(course: TutorCourse): Generator<string> {
	yield `Target: ${course.target}/${TUTOR_MAX_LEVEL}`;
	if (course.cwd) yield `Folder: ${label(shortenPath(course.cwd))}`;
	for (const [group, skills] of Map.groupBy(course.subskills, skill => skill.group)) {
		if (group) yield label(group);
		for (const skill of skills)
			yield `${renderAsciiBar(skill.level / TUTOR_MAX_LEVEL, { width: TUTOR_MAX_LEVEL, showPercent: false })} ${skill.level}/${TUTOR_MAX_LEVEL}  ${label(skill.name)}`;
	}
	if (course.preferences.length) yield "Preferences";
	for (const preference of course.preferences) yield label(preference);
}

/** One control of the dashboard's action bar, for both renderers. */
export interface TutorDashboardButton {
	/** The action a click sends ({@link TutorDashboardModel.action}). */
	readonly id:
		| "resume"
		| "resume-conversation"
		| "resume-fresh"
		| "resume-cancel"
		| "delete"
		| "delete-confirm"
		| "delete-cancel"
		| "close";
	readonly label: string;
	readonly tone?: "accent" | "error";
	readonly keys?: readonly string[];
}

interface Options {
	rows: () => number;
	onClose: (result: TutorDashboardResult) => void;
}
export class TutorDashboardModel {
	readonly courses = signal<TutorCourse[]>([]);
	readonly selected = signal(0);
	readonly status = signal("");
	readonly pendingDelete = signal<string | undefined>(undefined);
	/** Course whose Resume is waiting on a choice: its old conversation, or a fresh start. */
	readonly pendingResume = signal<string | undefined>(undefined);
	/** Ids of the courses whose last conversation can still be opened. */
	readonly #continuable = signal<ReadonlySet<string>>(new Set());
	readonly detailOffset = signal(0);
	readonly #host: TutorDashboardHost;
	readonly #options: Options;
	#removing = false;
	constructor(host: TutorDashboardHost, options: Options) {
		this.#host = host;
		this.#options = options;
	}
	get activeId() {
		return this.#host.activeId;
	}
	screenRows(): number {
		return this.#options.rows();
	}
	async load(): Promise<void> {
		const courses = await this.#host.list();
		const continuable = new Set<string>();
		for (const course of courses) if (await this.#host.hasConversation(course)) continuable.add(course.id);
		batch(() => {
			this.courses.set(courses);
			this.#continuable.set(continuable);
			this.#move(this.selected.peek());
		});
	}
	#move(index: number): void {
		this.selected.set(Math.max(0, Math.min(index, this.courses.peek().length - 1)));
		this.detailOffset.set(0);
		this.#disarm();
	}
	#disarm(): void {
		if (this.pendingDelete.peek() !== undefined || this.pendingResume.peek() !== undefined) {
			this.pendingDelete.set(undefined);
			this.pendingResume.set(undefined);
			this.status.set("");
		}
	}
	async #remove(id: string): Promise<void> {
		this.#removing = true;
		try {
			await this.#host.remove(id);
			await this.load();
			this.status.set("");
		} catch (error) {
			this.status.set(label(`Deletion failed: ${error}`));
		} finally {
			this.#removing = false;
		}
	}
	/** The action bar: Resume, Delete and Close; a pointer Delete asks first, as Confirm and Cancel. */
	buttons(): TutorDashboardButton[] {
		const course = this.courses()[this.selected()];
		if (course && this.pendingDelete() === course.id) {
			return [
				{ id: "delete-confirm", label: "Delete it", tone: "error", keys: ["d"] },
				{ id: "delete-cancel", label: "Keep it" },
			];
		}
		if (course && this.pendingResume() === course.id) {
			return [
				{ id: "resume-conversation", label: "Continue that conversation", tone: "accent", keys: ["enter"] },
				{ id: "resume-fresh", label: "Start fresh from my progress", keys: ["n"] },
				{ id: "resume-cancel", label: "Back", keys: ["esc"] },
			];
		}
		const close: TutorDashboardButton = { id: "close", label: "Close", keys: ["esc"] };
		if (!course) return [close];
		return [
			{ id: "resume", label: "Resume", tone: "accent", keys: ["enter"] },
			{ id: "delete", label: "Delete", keys: ["d"] },
			close,
		];
	}

	/** A click on the action bar: the keys' code. */
	action(act: string): void {
		switch (act) {
			case "resume":
			case "resume-conversation":
				this.key("enter");
				return;
			case "resume-fresh":
				this.key("n");
				return;
			case "resume-cancel":
				this.#disarm();
				return;
			case "delete":
			case "delete-confirm":
				this.key("d");
				return;
			case "delete-cancel":
				this.#disarm();
				return;
			case "close":
				this.key("escape");
				return;
		}
	}

	select(item: string, activate: boolean): void {
		const i = this.courses.peek().findIndex(course => course.id === item);
		if (i < 0) return;
		this.#move(i);
		if (activate) this.key("enter");
	}
	key(id: string): boolean {
		const i = this.selected.peek();
		const course = this.courses.peek()[i];
		// Resume asked which way: Enter and n answer it, Esc goes back to the list.
		const choosing = course !== undefined && this.pendingResume.peek() === course.id;
		if (id !== "d") this.#disarm();
		else if (choosing) {
			this.pendingResume.set(undefined);
			this.status.set("");
		}
		switch (id) {
			case "up":
			case "k":
				this.#move(i - 1);
				break;
			case "down":
			case "j":
				this.#move(i + 1);
				break;
			case "enter":
				if (!course || this.#removing) break;
				if (choosing) this.#options.onClose({ action: "resume", id: course.id, conversation: true });
				else if (this.#continuable.peek().has(course.id)) {
					this.pendingResume.set(course.id);
					this.status.set(`${label(course.topic)} has a conversation you can pick up where it stopped.`);
				} else this.#options.onClose({ action: "resume", id: course.id });
				break;
			case "n":
				if (!choosing || !course) return false;
				this.#options.onClose({ action: "resume", id: course.id });
				break;
			case "escape":
				if (!choosing) this.#options.onClose(undefined);
				break;
			case "q":
			case "ctrl+c":
				this.#options.onClose(undefined);
				break;
			case "d":
				if (!course || this.#removing) break;
				if (this.pendingDelete.peek() === course.id) {
					this.#disarm();
					void this.#remove(course.id);
				} else {
					this.pendingDelete.set(course.id);
					this.status.set(`Delete ${label(course.topic)}? Its progress goes with it.`);
				}
				break;
			case "pageUp":
				this.detailOffset.set(Math.max(0, this.detailOffset.peek() - 1));
				break;
			case "pageDown":
				if (course)
					this.detailOffset.set(
						Math.min(this.detailOffset.peek() + 1, Array.from(detailLines(course)).length - 1),
					);
				break;
			default:
				return false;
		}
		return true;
	}
}

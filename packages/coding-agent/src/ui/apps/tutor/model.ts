import { batch, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import type { TutorDashboardHost, TutorDashboardResult } from "../../../modes/view-model/apps/tutor";
import { renderAsciiBar } from "../../../modes/view-model/chrome/format";
import { courseComplete, courseProgress, TUTOR_MAX_LEVEL, type TutorCourse } from "../../../tutor/course";
import { shortenPath, TRUNCATE_LENGTHS } from "../../../utils/render-utils";

export const EMPTY = "No courses yet. Start one with /tutor <topic>.";
export const HINTS = "↑/↓ move · Enter resume · d delete · q close";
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

interface Options {
	rows: () => number;
	onClose: (result: TutorDashboardResult) => void;
}
export class TutorDashboardModel {
	readonly courses = signal<TutorCourse[]>([]);
	readonly selected = signal(0);
	readonly status = signal("");
	readonly pendingDelete = signal<string | undefined>(undefined);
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
		batch(() => {
			this.courses.set(courses);
			this.#move(this.selected.peek());
		});
	}
	#move(index: number): void {
		this.selected.set(Math.max(0, Math.min(index, this.courses.peek().length - 1)));
		this.detailOffset.set(0);
		this.#disarm();
	}
	#disarm(): void {
		if (this.pendingDelete.peek() !== undefined) {
			this.pendingDelete.set(undefined);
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
	select(item: string, activate: boolean): void {
		const i = this.courses.peek().findIndex(course => course.id === item);
		if (i < 0) return;
		this.#move(i);
		if (activate) this.key("enter");
	}
	key(id: string): boolean {
		const i = this.selected.peek();
		const course = this.courses.peek()[i];
		if (id !== "d") this.#disarm();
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
				if (course && !this.#removing) this.#options.onClose({ action: "resume", id: course.id });
				break;
			case "escape":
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
					this.status.set(`Press d again to delete ${label(course.topic)}.`);
				}
				break;
			case "pageup":
				this.detailOffset.set(Math.max(0, this.detailOffset.peek() - 1));
				break;
			case "pagedown":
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

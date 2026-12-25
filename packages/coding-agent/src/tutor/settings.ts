import { register } from "../config/registry";

export const cfgTutorEnabled = register({
	id: "tutor.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tasks",
		group: "Modes",
		label: "Tutor Mode",
		description: "Enable /tutor: the agent teaches you a topic by questioning and keeps each course's progress",
	},
});

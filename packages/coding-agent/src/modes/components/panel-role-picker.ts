import { computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { SelectSheet } from "../../ui/overlays/pickers/select-sheet";
import type { PanelRole } from "../../panel/types";
import { editLine, type LineState } from "../../ui/overlays/settings/line-edit";
import { fuzzyMatch } from "../../utils/fuzzy";

const MAX_VISIBLE_ROLES = 10;

export interface PanelRolePickerOptions {
	/** Saved panel roles keyed by role id, in configured order. */
	roles: Readonly<Record<string, PanelRole>>;
	/** Role id preselected and marked as the default, when configured. */
	defaultRole?: string;
	onSelect: (roleId: string) => void;
	onCancel: () => void;
}

/** Pick a saved role in configured order, with the default preselected. */
export function PanelRolePicker({ roles, defaultRole, onSelect, onCancel }: PanelRolePickerOptions): JSXNode {
	const rolesInOrder = Object.entries(roles).map(([id, role]) => {
		const models = role.members.map(member => member.model).join(", ");
		const count = `${role.members.length} member${role.members.length === 1 ? "" : "s"}`;
		const summary = `${role.strategy} · ${count} · ${models}`;
		return {
			id,
			label: id === defaultRole ? `${id} ✓` : id,
			detail: id === defaultRole ? `default · ${summary}` : summary,
		};
	});
	const filterable = rolesInOrder.length > MAX_VISIBLE_ROLES;
	const line = signal<LineState>({ text: "", cursor: 0 });
	const items = computed(() => {
		const query = line().text.trim();
		return query
			? rolesInOrder.filter(item => fuzzyMatch(query, `${item.label} ${item.detail}`).matches)
			: rolesInOrder;
	});
	const selected = signal<string | null>(
		rolesInOrder.find(item => item.id === defaultRole)?.id ?? rolesInOrder[0]?.id ?? null,
	);
	return jsx("col", {
		onKey: (key: KeyEvent) => {
			if (!filterable) return false;
			const next = editLine(line(), key);
			if (!next) return false;
			line.set(next);
			if (!items().some(item => item.id === selected())) selected.set(items()[0]?.id ?? null);
			return true;
		},
		children: SelectSheet({
			title: "Panel roles",
			noun: "roles",
			items,
			selected,
			query: filterable ? () => line().text : undefined,
			cursor: filterable ? () => line().cursor : undefined,
			term: { maxRows: MAX_VISIBLE_ROLES },
			current: defaultRole ? [defaultRole] : undefined,
			onPick: onSelect,
			onCancel,
		}),
	});
}

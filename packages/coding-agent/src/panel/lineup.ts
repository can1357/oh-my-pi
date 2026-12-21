import type { Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import type { PanelRunPreview } from "./runtime";

export function panelModelFamily(model: Model): string {
	const family = classifyModel(model.provider, model.id, { lenient: true }).class;
	return family === "unknown" ? "" : family;
}

export function panelPreviewDetails(preview: PanelRunPreview, request?: string): string[] {
	const details = [
		`Role: @${preview.role.roleId} · ${preview.role.role.strategy}`,
		...preview.members.map(member => {
			const parts = [`${member.index + 1}. ${member.selector}`];
			if (member.thinking !== undefined) parts.push(`thinking ${member.thinking}`);
			if (member.persona !== undefined) parts.push(`persona ${member.persona}`);
			return parts.join(" · ");
		}),
	];
	const normalized = request?.replace(/\s+/g, " ").trim();
	if (normalized) {
		const excerpt = normalized.length <= 160 ? normalized : `${normalized.slice(0, 157).trimEnd()}...`;
		details.push(`Request: ${excerpt}`);
	}
	return details.map(line => singleLine(stripControl(line)));
}

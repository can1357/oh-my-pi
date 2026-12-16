import { type UiNode, untrack } from "@oh-my-pi/pi-tui";

/** Every node under `node` (itself included) with native role `role`. */
export function withRole(node: UiNode, role: string): UiNode[] {
	return untrack(() => {
		const own = (node.props() as { role?: unknown }).role === role ? [node] : [];
		return [...own, ...node.children().flatMap(child => withRole(child, role))];
	});
}

/** Title of every turn usage footer under `nodes`, in order. */
export function footerTitles(nodes: readonly UiNode[]): unknown[] {
	return nodes.flatMap(node =>
		withRole(node, "omp.turn.usage").map(footer =>
			untrack(() => {
				const props = footer.props();
				return "title" in props ? props.title : undefined;
			}),
		),
	);
}

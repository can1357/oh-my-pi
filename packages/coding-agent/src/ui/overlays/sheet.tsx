/** @jsxImportSource @oh-my-pi/pi-tui */
/** Sheets: Tern draws a screen inside its own titled, sized, anchored `overlay`; terminal rows draw the screen bare. */
import { type Accessor, type JSX, type JSXNode, nativeRendering, type UiNode } from "@oh-my-pi/pi-tui";
import type { OverlayHandle, OverlayOptions } from "../shell/overlays";
import type { Shell } from "../shell/shell";

/** A sheet's `overlay` attributes: its role, head, size and anchor, and handlers kept on the layer. */
export type SheetAttributes = Omit<JSX.IntrinsicElements["overlay"], "children" | "page">;

/** `screen` in its sheet (centered, medium and modal unless `sheet` says otherwise) where Tern draws; as it is in terminal rows. */
export function sheetView(native: boolean, sheet: SheetAttributes, screen: JSXNode): JSXNode {
	if (!native) return screen;
	return (
		<overlay anchor="center" size="md" modal {...sheet}>
			{screen}
		</overlay>
	);
}

/** Mount `screen` as a sheet; focus goes to the screen (or what `options.focus` picks under it), never the sheet. */
export function showSheet(
	shell: Pick<Shell, "native" | "overlays">,
	sheet: SheetAttributes,
	screen: () => JSXNode,
	options?: OverlayOptions,
): OverlayHandle {
	if (!shell.native()) return shell.overlays.show(screen, options);
	const focus = options?.focus ?? true;
	const inner = (root: UiNode): UiNode => root.children()[0] ?? root;
	return shell.overlays.show(() => sheetView(true, sheet, screen()), {
		...options,
		focus: focus === false ? false : focus === true ? inner : root => focus(inner(root)),
	});
}

/** A root role only terminal rows carry (their painter draws the screen); Tern gets the node bare in its sheet. */
export function rowsRole(role: string): Accessor<string | undefined> {
	return () => (nativeRendering() ? undefined : role);
}

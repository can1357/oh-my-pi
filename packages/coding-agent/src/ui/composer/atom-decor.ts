import type { TspEditorDecoration } from "@oh-my-pi/pi-wire";
import { type AtomSymbols, formatAtomChip } from "../../atoms";
import { modelMentionLogo } from "../../config/provider-icons";
import type { PositionedAtom } from "./atom-doc";
import { draftImageBlob } from "./attachments";

/** An owned display range as Tern edits and copies it. Both endpoints are UTF-16 offsets. */
export function nativeAtomDecoration(
	{ from, to, data, image }: PositionedAtom,
	symbols?: AtomSymbols,
	loading = false,
): TspEditorDecoration {
	const chip = formatAtomChip(data, symbols);
	const blob = image?.data && !loading ? draftImageBlob(image) : chip.blob;
	const decor: TspEditorDecoration = { from, to, s: chip.style, atom: true, richAtom: data, plain: chip.plainCopy };
	if (blob) decor.blob = blob;
	if (data.type === "model") decor.leadingIcon = modelMentionLogo(data.selector);
	return decor;
}

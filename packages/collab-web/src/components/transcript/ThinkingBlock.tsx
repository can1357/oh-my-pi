import { ChevronRight } from "lucide-react";
import { type ReactNode, useState } from "react";

/** Collapsed thinking block that expands on click; shared by the collab transcript and the browser-relay panel. */
export function ThinkingBlock({
	text,
	redacted,
	className,
}: {
	text: string;
	redacted?: boolean;
	/** Extra class on the block, for hosts that restyle it. */
	className?: string;
}): ReactNode {
	const [open, setOpen] = useState(false);
	return (
		<div className={className ? `tr-think ${className}` : "tr-think"}>
			<button type="button" className="tr-think-head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
				<ChevronRight size={11} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
				thinking{redacted ? " · redacted" : ""}
			</button>
			{open && <div className="tr-think-body">{redacted ? "(redacted by provider)" : text}</div>}
		</div>
	);
}

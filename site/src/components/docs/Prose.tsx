import type { ReactNode } from "react";

/* Wrap docs page content. Styles inherit from `.prose` rules in styles.css;
   we don't sprinkle utilities on every <p> — content stays plain markup. */
export function Prose({ children, className = "" }: { children: ReactNode; className?: string }) {
	return <article className={`prose ${className}`}>{children}</article>;
}

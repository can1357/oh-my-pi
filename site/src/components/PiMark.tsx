type Props = {
	size?: number | string;
	title?: string;
	monochrome?: boolean;
	className?: string;
};

let uid = 0;

/**
 * Brand mark — a stylised pi formed by two columns linked by a horizontal
 * crossbar. Default fill is the magenta-iris-cyan brand gradient; pass
 * `monochrome` for the flat foreground variant used in dense UI chrome.
 */
export function PiMark({ size = 32, title, monochrome, className }: Props) {
	const id = `pi-mark-${++uid}`;
	return (
		<svg
			viewBox="0 0 64 64"
			width={size}
			height={size}
			className={className}
			role={title ? "img" : undefined}
			aria-hidden={title ? undefined : true}
			aria-labelledby={title ? id : undefined}
		>
			{title && <title id={id}>{title}</title>}
			{!monochrome && (
				<defs>
					<linearGradient id={`${id}-grad`} x1="0" y1="0" x2="1" y2="1">
						<stop offset="0" stopColor="oklch(0.7 0.24 340)" />
						<stop offset=".5" stopColor="oklch(0.62 0.21 295)" />
						<stop offset="1" stopColor="oklch(0.81 0.14 200)" />
					</linearGradient>
				</defs>
			)}
			<path fill={monochrome ? "currentColor" : `url(#${id}-grad)`} d="M10 14h45v9h-9v33h-9V23h-9v22h-9V23h-9z" />
		</svg>
	);
}

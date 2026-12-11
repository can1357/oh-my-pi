type Props = {
	/** Rendered height in px; width follows the mark's ~1:1.52 aspect. */
	size?: number;
	title?: string;
	className?: string;
};

let uid = 0;

/**
 * Stencil pen-through-layers mark, verbatim from the stencil.so production
 * component (`apps/web/src/components/StencilMark.tsx`): top layer solid,
 * lower layers as outlines, pen separated by a negative-space slot. Renders
 * in currentColor with the production crop (viewBox 42 6 116 176).
 */
export function StencilMark({ size = 18, title, className }: Props) {
	const id = `stencil-mark-${++uid}`;
	const width = Math.round((size * 116) / 176);
	return (
		<svg
			viewBox="42 6 116 176"
			width={width}
			height={size}
			className={className}
			role={title ? "img" : undefined}
			aria-hidden={title ? undefined : true}
			aria-labelledby={title ? id : undefined}
		>
			{title && <title id={id}>{title}</title>}
			<defs>
				<mask id={`${id}-slot`}>
					<rect width="200" height="200" fill="white" />
					<line x1="100" y1="14" x2="100" y2="186" stroke="black" strokeWidth="28" />
				</mask>
			</defs>
			<g mask={`url(#${id}-slot)`}>
				<polygon points="100,45 150,70 100,95 50,70" fill="currentColor" />
				<polygon
					points="100,75 150,100 100,125 50,100"
					fill="none"
					stroke="currentColor"
					strokeWidth="8"
					strokeLinejoin="round"
				/>
				<polygon
					points="100,105 150,130 100,155 50,130"
					fill="none"
					stroke="currentColor"
					strokeWidth="8"
					strokeLinejoin="round"
				/>
			</g>
			<line x1="100" y1="30" x2="100" y2="172" stroke="currentColor" strokeWidth="8" strokeLinecap="round" />
			<circle cx="100" cy="26" r="9" fill="currentColor" />
		</svg>
	);
}

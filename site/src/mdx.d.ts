/// <reference types="mdx" />

declare module "*.mdx" {
	import type { MDXProps } from "mdx/types";
	export const meta: {
		group: string;
		slug: string;
		title: string;
		lede?: string;
	};
	const MDXComponent: (props: MDXProps) => JSX.Element;
	export default MDXComponent;
}

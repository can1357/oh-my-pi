import { MDXProvider } from "@mdx-js/react";
import type { MDXComponents } from "mdx/types";
import type { ComponentType } from "react";
import { Link } from "react-router-dom";
import { truncateDescription } from "../../seo";
import { Seo } from "../Seo";
import { PageHeader } from "./PageHeader";
import { Prose } from "./Prose";

/* ---------------------------------------------------------------- *
 *  MDX → docs page bridge. Each `pages/<slug>.mdx` exports its frontmatter as
 *  `meta` and a default component. `defineMdxPage` wraps the body
 *  in <PageHeader/> + <Prose/> and remaps native HTML to our
 *  router-aware primitives so authors only write content.
 * ---------------------------------------------------------------- */

export type MdxMeta = {
	group: string;
	slug: string;
	title: string;
	lede?: string;
	description?: string;
};

const components: MDXComponents = {
	a: ({ href, children, ...rest }) => {
		if (href && /^\/(?!\/)/.test(href)) {
			return (
				<Link to={href} {...rest}>
					{children}
				</Link>
			);
		}
		return (
			<a href={href} {...rest}>
				{children}
			</a>
		);
	},
};

export type DocsPageComponent = ComponentType & { pageMeta: MdxMeta };

export function defineMdxPage(Body: ComponentType, meta: MdxMeta): DocsPageComponent {
	function MdxDocPage() {
		/* Slug "" is the /docs index. The lede doubles as the meta
		   description: PageHeader renders it as the page's first paragraph,
		   which is also what the prerender step extracts. */
		return (
			<>
				<Seo
					title={meta.slug === "" ? "Docs — omp" : `${meta.title} — omp docs`}
					description={truncateDescription(meta.description ?? meta.lede ?? "") || undefined}
					path={meta.slug === "" ? "/docs" : `/docs/${meta.slug}`}
				/>
				<PageHeader group={meta.group} slug={meta.slug} title={meta.title} lede={meta.lede} />
				<Prose>
					<MDXProvider components={components}>
						<Body />
					</MDXProvider>
				</Prose>
			</>
		);
	}
	MdxDocPage.displayName = `MdxDocPage(${meta.slug})`;
	return Object.assign(MdxDocPage, { pageMeta: meta });
}

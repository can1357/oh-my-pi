import mdx from "@mdx-js/rollup";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMdxFrontmatter from "remark-mdx-frontmatter";
import { defineConfig } from "vite";

/** A HAST node, as far as `headingIds` reads it. */
type HastNode = {
	type: string;
	tagName?: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: HastNode[];
};

/** Rehype plugin: GitHub-style `id`s on h2–h4 so docs `#section` links resolve. */
function headingIds() {
	const text = (node: HastNode): string =>
		node.type === "text" ? (node.value ?? "") : (node.children ?? []).map(text).join("");
	return (tree: HastNode) => {
		const seen = new Map<string, number>();
		const walk = (node: HastNode) => {
			if (node.type === "element" && /^h[2-4]$/.test(node.tagName ?? "")) {
				const base = text(node)
					.toLowerCase()
					.trim()
					.replace(/[^\p{L}\p{N}\s_-]/gu, "")
					.replace(/\s/g, "-");
				const count = seen.get(base) ?? 0;
				seen.set(base, count + 1);
				node.properties = { ...node.properties, id: count ? `${base}-${count}` : base };
			}
			node.children?.forEach(walk);
		};
		walk(tree);
	};
}

export default defineConfig({
	plugins: [
		{
			enforce: "pre",
			...mdx({
				jsxImportSource: "react",
				providerImportSource: "@mdx-js/react",
				remarkPlugins: [remarkGfm, remarkFrontmatter, [remarkMdxFrontmatter, { name: "meta" }]],
				rehypePlugins: [headingIds],
			}),
		},
		react({ include: /\.(jsx|tsx|mdx)$/ }),
		tailwindcss(),
	],
});

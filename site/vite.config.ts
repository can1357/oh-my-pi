import mdx from '@mdx-js/rollup';
import rehypeShiki, { type RehypeShikiOptions } from '@shikijs/rehype';
import rehypeSlug from 'rehype-slug';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMdxFrontmatter from 'remark-mdx-frontmatter';
import { defineConfig, type Plugin } from 'vite';
import solid from 'vite-plugin-solid';
import { remarkAlerts } from './src/docs/shell/pipeline/alerts';
import { codeDark, codeLight } from './src/docs/shell/pipeline/codeTheme';
import { fenceLang } from './src/docs/shell/pipeline/fenceLang';
import { rehypeUnwrapRoots } from './src/docs/shell/pipeline/unwrapRoots';

/** Fences are highlighted at build time in both polarities at once: every token carries
    `--shiki-light` and `--shiki-dark` and no inline colour; the library's `shiki.css` picks
    one. Grammars load on first use; an unknown language falls back to plain text. */
const shiki: RehypeShikiOptions = {
   themes: { light: codeLight, dark: codeDark },
   defaultColor: false,
   defaultLanguage: 'text',
   fallbackLanguage: 'text',
   lazy: true,
   transformers: [fenceLang],
};

/** The docs pipeline: `.mdx` → Solid JSX (components resolved through `solid-mdx`), the
    frontmatter exported as `meta`, GFM, alert blockquotes as `Callout`, heading ids and
    highlighted fences. `vite-plugin-solid` then compiles that JSX like any component. */
function docsMdx(): Plugin {
   const compiler = mdx({
      jsx: true,
      jsxImportSource: 'solid-js',
      providerImportSource: 'solid-mdx',
      elementAttributeNameCase: 'html',
      stylePropertyNameCase: 'css',
      remarkPlugins: [
         remarkFrontmatter,
         [remarkMdxFrontmatter, { name: 'meta' }],
         remarkGfm,
         remarkAlerts,
      ],
      // Unwrapping comes after Shiki, which is what wraps each fence in a root.
      rehypePlugins: [rehypeSlug, [rehypeShiki, shiki], rehypeUnwrapRoots],
   });
   return {
      name: 'omp-docs-mdx',
      enforce: 'pre',
      config(config, env) {
         compiler.config(config, env);
      },
      async transform(code, id) {
         // `page.mdx?raw` is the file's text for "Copy page", already a module: not MDX to compile.
         if (/[?&]raw\b/.test(id)) return undefined;
         const compiled = await compiler.transform(code, id);
         if (!compiled) return undefined;
         const map = compiled.map;
         return {
            code: compiled.code,
            map: map == null || typeof map === 'string' ? (map ?? null) : JSON.stringify(map),
            moduleType: 'js',
         };
      },
   };
}

export default defineConfig({
   plugins: [docsMdx(), solid({ extensions: ['.mdx'], ssr: true })],
});

#!/usr/bin/env bun
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { canonicalFor, prerenderPages } from '../dist-server/entry-server.js';
import { indexPage } from './search-index';

const ROOT = path.resolve(import.meta.dir, '..');
const DIST = path.join(ROOT, 'dist');
const SEO = '<!--seo-head-->';
const BODY = '<!--ssr-html-->';
const template = await Bun.file(path.join(DIST, 'index.html')).text();
if (!template.includes(SEO) || !template.includes(BODY)) {
   throw new Error('dist/index.html is missing the prerender markers');
}

const searchIndex = [];
const urls: string[] = [];
const headers = ['/llms.txt', '/llms-full.txt'].map(url => `${url}\n  X-Robots-Tag: noindex`);
const llms = ['# omp docs', '', '> omp is a terminal coding agent. Every page below is also served as Markdown.'];
const llmsFull: string[] = [];
let lastGroup = '';

for await (const { url, html, head, manual, noindex, missing } of prerenderPages()) {
   if (!head.includes('<title>') || (noindex ? !head.includes('content="noindex"') : !head.includes('rel="canonical"'))) {
      throw new Error(`Missing build-time metadata for ${url}`);
   }
   if (!missing && !/<h1[\s>]/.test(html)) throw new Error(`Missing rendered title for ${url}`);
   const file = missing ? '404.html' : url === '/' ? 'index.html' : `${url.slice(1)}.html`;
   const page = template.replace(SEO, () => head).replace(BODY, () => html);
   await Bun.write(path.join(DIST, file), missing ? page : page.replace('<div id="root">', '<div id="root" data-prerendered>'));
   if (!noindex) urls.push(canonicalFor(url));
   if (!manual) continue;

   const { page: doc, markdown } = manual;
   searchIndex.push(...(await indexPage(html, doc.href, doc.title)));
   const markdownPath = `/docs/${doc.path || 'index'}.md`;
   await Bun.write(path.join(DIST, markdownPath), markdown);
   headers.push(`${markdownPath}\n  Link: <${canonicalFor(doc.href)}>; rel="canonical"`);
   if (doc.section.heading !== lastGroup) {
      lastGroup = doc.section.heading;
      llms.push('', `## ${lastGroup}`, '');
   }
   llms.push(`- [${doc.title}](${canonicalFor(markdownPath)})${doc.summary ? `: ${doc.summary}` : ''}`);
   llmsFull.push(markdown);
}

// Cloudflare Pages ignores rules after the first 100.
if (headers.length > 100) throw new Error(`Cloudflare Pages accepts at most 100 _headers rules; generated ${headers.length}`);
await Promise.all([
   Bun.write(path.join(DIST, 'docs-search.json'), JSON.stringify(searchIndex)),
   Bun.write(path.join(DIST, '_headers'), `${headers.join('\n\n')}\n`),
   Bun.write(path.join(DIST, 'llms.txt'), `${llms.join('\n')}\n`),
   Bun.write(path.join(DIST, 'llms-full.txt'), llmsFull.join('\n---\n\n')),
   Bun.write(path.join(DIST, 'sitemap.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(url => `  <url><loc>${url}</loc></url>`).join('\n')}\n</urlset>\n`),
]);
await fs.rm(path.join(ROOT, 'dist-server'), { recursive: true, force: true });
console.log(`Prerendered ${urls.length} indexable routes, the OG card, and 404.html`);

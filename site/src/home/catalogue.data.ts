import type { IconName, Tone } from '@stencil-hq/ui';

/** One capability shown in the "What is in the box" catalogue. */
export interface Capability {
   title: string;
   /** Plain one-line description of what it does for the developer. */
   line: string;
   /** Manual page that covers this capability. */
   doc: string;
   /** Colour family: `blue` (omp magenta) for editor/code/core, `purple` (omp cyan) for runtime/agents/web. */
   tone: Extract<Tone, 'blue' | 'purple'>;
   /** Glyph for primary capabilities; omitted on secondary rows. */
   icon?: IconName;
}

/** Primary capabilities: icon-led and prominent at the top of the catalogue. */
export const FEATURED_CAPABILITIES: Capability[] = [
   {
      title: 'LSP on every edit',
      line: 'Type checks, definitions, and workspace renames update imports and re-exports automatically.',
      doc: '/docs/code-intelligence',
      tone: 'blue',
      icon: 'code',
   },
   {
      title: 'Real debugger control',
      line: 'Attaches lldb, dlv, or debugpy to step through crashes, read frames, and evaluate state.',
      doc: '/docs/code-intelligence',
      tone: 'blue',
      icon: 'wrench',
   },
   {
      title: 'Hash-anchored edits & AST refactors',
      line: 'Rejects stale patches by content hash, previews codemods, and resolves merge conflicts.',
      doc: '/docs/editing',
      tone: 'blue',
      icon: 'edit',
   },
   {
      title: 'Native shell & search',
      line: 'In-process bash 5.3, ripgrep, glob, and find—fast everywhere, including Windows without WSL.',
      doc: '/docs/files',
      tone: 'blue',
      icon: 'terminal',
   },
   {
      title: 'Parallel subagents',
      line: 'Fans work out across isolated git worktrees and returns schema-validated results.',
      doc: '/docs/subagents',
      tone: 'purple',
      icon: 'layers',
   },
   {
      title: 'Web search & live browser',
      line: 'Searches the web, reads docs and PDFs as markdown, and drives Chromium or open Chrome tabs.',
      doc: '/docs/web',
      tone: 'purple',
      icon: 'globe',
   },
];

/** Secondary capabilities: compact rows beneath the featured grid. */
export const MORE_CAPABILITIES: Capability[] = [
   {
      title: 'Python & Bun kernels',
      line: 'Persistent eval runtimes that call back into the agent’s own tools.',
      doc: '/docs/tools',
      tone: 'purple',
   },
   {
      title: 'Project memory',
      line: 'Retains codebase facts and lessons across sessions, local or via Hindsight and Mnemopi.',
      doc: '/docs/memory',
      tone: 'purple',
   },
   {
      title: 'Prioritized code review',
      line: '/review ranks issues P0–P3 with confidence scores and a ship verdict.',
      doc: '/docs/review',
      tone: 'blue',
   },
   {
      title: 'Atomic commits',
      line: 'Splits unrelated changes into dependency-ordered commits with validated messages.',
      doc: '/docs/commit',
      tone: 'blue',
   },
   {
      title: 'Works with existing repo config',
      line: 'Reads AGENTS.md, CLAUDE.md, .claude/, .codex/config.toml, and opencode.json as committed.',
      doc: '/docs/context-files',
      tone: 'purple',
   },
   {
      title: 'Editor integration (ACP)',
      line: 'Runs inside Zed with your open buffers, editor save path, and permission prompts.',
      doc: '/docs/acp',
      tone: 'blue',
   },
];

/** A family of built-in tools; `gated` tools are off until a setting turns them on. */
export interface ToolFamily {
   name: string;
   tools: { name: string; gated?: true }[];
}

/** The README's tool roster, family by family. */
export const TOOL_FAMILIES: ToolFamily[] = [
   {
      name: 'Files & search',
      tools: [
         { name: 'read' },
         { name: 'write' },
         { name: 'edit' },
         { name: 'ast_edit' },
         { name: 'ast_grep' },
         { name: 'grep' },
         { name: 'glob' },
      ],
   },
   { name: 'Runtime', tools: [{ name: 'bash' }, { name: 'eval' }] },
   {
      name: 'Code intelligence',
      tools: [{ name: 'lsp' }, { name: 'debug' }, { name: 'security_scan', gated: true }],
   },
   {
      name: 'Coordination',
      tools: [{ name: 'task' }, { name: 'wait' }, { name: 'todo' }, { name: 'ask' }],
   },
   {
      name: 'Desktop & web',
      tools: [
         { name: 'browser' },
         { name: 'computer' },
         { name: 'web_search' },
         { name: 'github', gated: true },
         { name: 'generate_image', gated: true },
         { name: 'tts', gated: true },
      ],
   },
   {
      name: 'Memory & skills',
      tools: [
         { name: 'checkpoint', gated: true },
         { name: 'rewind', gated: true },
         { name: 'retain', gated: true },
         { name: 'recall', gated: true },
         { name: 'reflect', gated: true },
         { name: 'memory_edit', gated: true },
         { name: 'learn' },
         { name: 'manage_skill' },
      ],
   },
];

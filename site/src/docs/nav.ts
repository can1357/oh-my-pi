/* ---------------------------------------------------------------- *
 *  Docs sidebar — single source of truth for ordering, slugs and
 *  page titles. `path` is appended to /docs.
 * ---------------------------------------------------------------- */

/** One labeled sidebar section and its ordered documentation pages. */
export type DocsNavGroup = {
   heading: string;
   pages: ReadonlyArray<{
      path: string;
      title: string;
      summary?: string;
   }>;
};

/** Ordered information architecture shared by the docs sidebar and page headers. */
export const docsNav: ReadonlyArray<DocsNavGroup> = [
   {
      heading: 'Get started',
      pages: [
         { path: '', title: 'Overview', summary: 'What omp is and where to begin.' },
         {
            path: 'install',
            title: 'Install & update',
            summary: 'Install, update, and uninstall omp.',
         },
         {
            path: 'quickstart',
            title: 'Quickstart',
            summary: 'Sign in, pick a model, and finish a first task.',
         },
         {
            path: 'how-it-works',
            title: 'How omp works',
            summary: 'Sessions, tools, models, and approvals in one picture.',
         },
         {
            path: 'coming-from',
            title: 'Coming from other agents',
            summary: 'Bring your setup from Claude Code, Codex, OpenCode, or pi.',
         },
         {
            path: 'best-practices',
            title: 'Best practices',
            summary: 'Prompt well and keep omp on track.',
         },
      ],
   },
   {
      heading: 'Using omp',
      pages: [
         {
            path: 'using',
            title: 'Using omp',
            summary: 'The prompt, the transcript, and steering a running turn.',
         },
         { path: 'plan', title: 'Plan mode', summary: 'Agree on a plan before any code changes.' },
         {
            path: 'goal',
            title: 'Goals & loops',
            summary: 'Let omp work toward an objective on its own.',
         },
         {
            path: 'tern',
            title: 'Tern',
            summary: 'A native terminal that gives omp live cards and panes.',
         },
         { path: 'voice', title: 'Voice', summary: 'Talk to omp and hear it answer.' },
      ],
   },
   {
      heading: 'Sessions & context',
      pages: [
         {
            path: 'sessions',
            title: 'Sessions',
            summary: 'Resume, name, pin, move, share, and clean up sessions.',
         },
         {
            path: 'session-tree',
            title: 'Session tree',
            summary: 'Rewind to an earlier turn or fork a new path.',
         },
         {
            path: 'context',
            title: 'Context & compaction',
            summary: 'Keep long sessions sharp as the context fills.',
         },
         { path: 'memory', title: 'Memory', summary: 'Let omp remember across sessions.' },
      ],
   },
   {
      heading: 'Models & accounts',
      pages: [
         { path: 'providers', title: 'Providers', summary: 'Connect an account or API key.' },
         {
            path: 'roles',
            title: 'Models & roles',
            summary: 'Pick models, thinking levels, presets, and fallbacks.',
         },
         {
            path: 'usage',
            title: 'Speed, usage & cost',
            summary: 'Fast and slow modes, usage limits, and cost.',
         },
         {
            path: 'custom-models',
            title: 'Custom & local models',
            summary: 'Run local models or any compatible endpoint.',
         },
         {
            path: 'prewalk',
            title: 'Prewalk',
            summary: 'Plan with a strong model, build with a fast one.',
         },
      ],
   },
   {
      heading: 'Tools & capabilities',
      pages: [
         {
            path: 'files',
            title: 'Files & shell',
            summary: 'Read, search, and run commands in your project.',
         },
         {
            path: 'editing',
            title: 'Editing code',
            summary: 'How omp changes files, and how to undo it.',
         },
         {
            path: 'code-intelligence',
            title: 'Code intelligence & debugging',
            summary: 'Language servers and debuggers for safer changes.',
         },
         {
            path: 'web',
            title: 'Web & browser',
            summary: 'Search the web, read pages, and drive a browser.',
         },
         {
            path: 'computer',
            title: 'Desktop control',
            summary: 'Let omp operate apps on your desktop.',
         },
         {
            path: 'review',
            title: 'Code review',
            summary: 'Review changes, pull requests, and plans.',
         },
         {
            path: 'commit',
            title: 'Commits & git',
            summary: 'Clean commits, a git view, and worktrees.',
         },
         {
            path: 'github',
            title: 'GitHub & GitLab',
            summary: 'Issues, pull requests, and CI from the session.',
         },
      ],
   },
   {
      heading: 'Agents & collaboration',
      pages: [
         {
            path: 'subagents',
            title: 'Subagents',
            summary: 'Delegate work to parallel agents and background jobs.',
         },
         {
            path: 'advisor',
            title: 'Advisor',
            summary: 'Add a second model that reviews as you go.',
         },
         { path: 'vibe', title: 'Vibe mode', summary: 'Direct a team of persistent workers.' },
         {
            path: 'collab',
            title: 'Collab & streaming',
            summary: 'Share a live session with teammates or viewers.',
         },
      ],
   },
   {
      heading: 'Safety & privacy',
      pages: [
         {
            path: 'approvals',
            title: 'Tool approvals',
            summary: 'Choose what runs on its own and what asks first.',
         },
         {
            path: 'privacy',
            title: 'What leaves your machine',
            summary: 'Where your code, prompts, and credentials go.',
         },
         {
            path: 'secrets',
            title: 'Credentials & secrets',
            summary: 'How sign-ins and keys are stored and shared.',
         },
         {
            path: 'security',
            title: 'Security scans',
            summary: 'Find vulnerabilities with a dedicated review.',
         },
      ],
   },
   {
      heading: 'Customize',
      pages: [
         {
            path: 'settings',
            title: 'Settings',
            summary: 'Where settings live and how to change them.',
         },
         {
            path: 'extend',
            title: 'Ways to extend omp',
            summary: 'Pick the right customization for the job.',
         },
         {
            path: 'context-files',
            title: 'Context files',
            summary: 'Give omp standing project instructions.',
         },
         { path: 'skills', title: 'Skills', summary: 'Reusable playbooks omp loads when needed.' },
         {
            path: 'prompt-templates',
            title: 'Prompt templates & keywords',
            summary: 'Turn prompts into commands and one-word modes.',
         },
         {
            path: 'ttsr',
            title: 'Stream rules',
            summary: 'Correct the model the moment it goes off track.',
         },
         { path: 'mcp', title: 'MCP servers', summary: 'Connect external tools over MCP.' },
         {
            path: 'plugins',
            title: 'Plugins & marketplaces',
            summary: 'Install and manage packaged extensions.',
         },
         {
            path: 'themes',
            title: 'Themes & status line',
            summary: 'Change colors, symbols, and the status line.',
         },
      ],
   },
   {
      heading: 'Build & integrate',
      pages: [
         {
            path: 'extension-authoring',
            title: 'Authoring extensions',
            summary: 'Write hooks, tools, and commands in TypeScript.',
         },
         {
            path: 'subagent-authoring',
            title: 'Authoring subagents',
            summary: 'Define reusable specialist agents.',
         },
         {
            path: 'mcp-authoring',
            title: 'Authoring MCP servers',
            summary: 'Build an MCP server for omp.',
         },
         { path: 'headless', title: 'Headless & CI', summary: 'Run omp in scripts and pipelines.' },
         { path: 'sdk', title: 'SDK', summary: 'Embed omp in a Bun application.' },
         { path: 'rpc', title: 'RPC', summary: 'Drive omp over JSON lines from any language.' },
         {
            path: 'acp',
            title: 'Editors (ACP)',
            summary: 'Use omp from Zed and other ACP editors.',
         },
      ],
   },
   {
      heading: 'Reference & help',
      pages: [
         { path: 'cli', title: 'CLI reference', summary: 'Every command and flag.' },
         { path: 'slash', title: 'Slash commands', summary: 'Every in-session command.' },
         {
            path: 'keybindings',
            title: 'Keybindings',
            summary: 'Default shortcuts and how to change them.',
         },
         { path: 'env', title: 'Environment variables', summary: 'Variables omp reads, by task.' },
         {
            path: 'tools',
            title: 'Built-in tools',
            summary: 'What each tool does and how to turn it on or off.',
         },
         {
            path: 'session-format',
            title: 'Session format',
            summary: 'The session file format, for tooling.',
         },
         {
            path: 'troubleshooting',
            title: 'Troubleshooting',
            summary: 'Fix common problems fast.',
         },
      ],
   },
];

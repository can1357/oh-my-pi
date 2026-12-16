    (function() {
      'use strict';

      const marked = new globalThis.ompMarkdown.Marked();
      const compactionEntryLabel = globalThis.ompCompactionEntryLabel;
      const THEME_STORAGE_KEY = 'omp-export-theme';
      const themeSelect = document.getElementById('theme-select');
      let themePreference = 'auto';
      try {
        const stored = localStorage.getItem(THEME_STORAGE_KEY);
        if (stored === 'light' || stored === 'dark' || stored === 'auto') themePreference = stored;
      } catch {}

      function applyThemePreference(next) {
        themePreference = next;
        if (next === 'light' || next === 'dark') document.documentElement.dataset.theme = next;
        else delete document.documentElement.dataset.theme;
        if (themeSelect) themeSelect.value = next;
        try {
          localStorage.setItem(THEME_STORAGE_KEY, next);
        } catch {}
      }

      applyThemePreference(themePreference);
      if (themeSelect) themeSelect.addEventListener('change', () => applyThemePreference(themeSelect.value));

      // ============================================================
      // BOOT
      // ============================================================
      //
      // Two boot paths share this template:
      //  - Static export: session JSON rides base64-embedded in #session-data.
      //  - Share viewer: share-loader.js sets `window.__OMP_SESSION_DATA__` to
      //    a promise resolving to the session JSON (fetched + decrypted).
      // The entire app lives in bootSession(); its body keeps the original
      // one-level indentation to avoid a whole-file reindent.
      function bootSession(data) {
      const { systemPrompt, tools, subSessions, trace } = data;
      let { header, entries } = data;
      let activeSessionKey = '';
      let sessionContext = { entries, prefix: '', idPrefix: 'entry-' };

      // ============================================================
      // URL PARAMETER HANDLING
      // ============================================================

      // Parse URL parameters for deep linking: leafId and targetId
      // Check for injected params (when loaded in iframe via srcdoc) or use window.location
      const injectedParams = document.querySelector('meta[name="pi-url-params"]');
      const searchString = injectedParams ? injectedParams.content : window.location.search.substring(1);
      const urlParams = new URLSearchParams(searchString);
      const urlLeafId = urlParams.get('leafId');
      const urlTargetId = urlParams.get('targetId');
      // Use URL leafId if provided, otherwise fall back to session default
      let leafId = urlLeafId || data.leafId;

      // ============================================================
      // DATA STRUCTURES
      // ============================================================

      // Entry lookup by ID
      const byId = new Map();
      const toolCallMap = new Map();
      const labelMap = new Map();

      function indexSession() {
        byId.clear();
        toolCallMap.clear();
        labelMap.clear();
        for (const entry of entries) {
          byId.set(entry.id, entry);
          if (entry.type === 'label' && entry.targetId && entry.label) {
            labelMap.set(entry.targetId, entry.label);
          }
          if (entry.type !== 'message' || entry.message.role !== 'assistant') continue;
          const content = entry.message.content;
          if (!Array.isArray(content)) continue;
          for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
            const block = content[blockIndex];
            if (block.type === 'toolCall') {
              toolCallMap.set(block.id, {
                name: block.name,
                arguments: block.arguments,
                entryId: entry.id,
                blockIndex,
              });
            }
          }
        }
      }
      indexSession();

      // ============================================================
      // TREE DATA PREPARATION (no DOM, pure data)
      // ============================================================

      /**
       * Build tree structure from flat entries.
       * Returns array of root nodes, each with { entry, children, label }.
       */
      function buildTree() {
        const nodeMap = new Map();
        const roots = [];

        // Create nodes
        for (const entry of entries) {
          nodeMap.set(entry.id, { 
            entry, 
            children: [],
            label: labelMap.get(entry.id)
          });
        }

        // Build parent-child relationships
        for (const entry of entries) {
          const node = nodeMap.get(entry.id);
          if (entry.parentId === null || entry.parentId === undefined || entry.parentId === entry.id) {
            roots.push(node);
          } else {
            const parent = nodeMap.get(entry.parentId);
            if (parent) {
              parent.children.push(node);
            } else {
              roots.push(node);
            }
          }
        }

        // Sort children by timestamp. Use an explicit stack so valid, deep
        // conversation chains do not exhaust the browser call stack.
        const sortStack = [...roots];
        while (sortStack.length > 0) {
          const node = sortStack.pop();
          node.children.sort((a, b) =>
            new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime()
          );
          for (let i = node.children.length - 1; i >= 0; i--) {
            sortStack.push(node.children[i]);
          }
        }

        return roots;
      }

      /**
       * Build set of entry IDs on path from root to target.
       */
      function buildActivePathIds(targetId) {
        const ids = new Set();
        let current = byId.get(targetId);
        while (current) {
          ids.add(current.id);
          // Stop if no parent or self-referencing (root)
          if (!current.parentId || current.parentId === current.id) {
            break;
          }
          current = byId.get(current.parentId);
        }
        return ids;
      }

      /**
       * Get array of entries from root to target (the conversation path).
       */
      function getPath(targetId) {
        const path = [];
        let current = byId.get(targetId);
        while (current) {
          path.unshift(current);
          // Stop if no parent or self-referencing (root)
          if (!current.parentId || current.parentId === current.id) {
            break;
          }
          current = byId.get(current.parentId);
        }
        return path;
      }

      /**
       * Flatten tree into list with indentation and connector info.
       * Returns array of { node, indent, showConnector, isLast, gutters, isVirtualRootChild, multipleRoots }.
       * Matches tree-selector.ts logic exactly.
       */
      function flattenTree(roots, activePathIds) {
        const result = [];
        const multipleRoots = roots.length > 1;

        // Mark which subtrees contain the active leaf. Use iterative post-order
        // traversal so valid, deep conversation chains do not exhaust the
        // browser call stack.
        const containsActive = new Map();
        const allNodes = [];
        const activeStack = [...roots];
        while (activeStack.length > 0) {
          const node = activeStack.pop();
          allNodes.push(node);
          for (let i = node.children.length - 1; i >= 0; i--) {
            activeStack.push(node.children[i]);
          }
        }
        for (let i = allNodes.length - 1; i >= 0; i--) {
          const node = allNodes[i];
          let has = activePathIds.has(node.entry.id);
          for (const child of node.children) {
            if (containsActive.get(child)) has = true;
          }
          containsActive.set(node, has);
        }

        // Stack: [node, indent, showConnector, isLast, gutters, isVirtualRootChild]
        const stack = [];

        // Add roots (prioritize branch containing active leaf)
        const orderedRoots = [...roots].sort((a, b) => 
          Number(containsActive.get(b)) - Number(containsActive.get(a))
        );
        for (let i = orderedRoots.length - 1; i >= 0; i--) {
          const isLast = i === orderedRoots.length - 1;
          stack.push([orderedRoots[i], multipleRoots ? 1 : 0, multipleRoots, isLast, [], multipleRoots]);
        }

        while (stack.length > 0) {
          const [node, indent, showConnector, isLast, gutters, isVirtualRootChild] = stack.pop();

          result.push({ node, indent, showConnector, isLast, gutters, isVirtualRootChild, multipleRoots });

          const children = node.children;
          const multipleChildren = children.length > 1;

          // Order children (active branch first)
          const orderedChildren = [...children].sort((a, b) => 
            Number(containsActive.get(b)) - Number(containsActive.get(a))
          );

          // Real branch points add visual depth, and a virtual root's direct
          // children (the session roots) nest one level under the shared
          // column-0 root. Linear continuations otherwise stay aligned.
          const childIndent = multipleChildren || isVirtualRootChild ? indent + 1 : indent;

          // Build gutters for children
          const connectorDisplayed = showConnector && !isVirtualRootChild;
          const currentDisplayIndent = multipleRoots ? Math.max(0, indent - 1) : indent;
          const connectorPosition = Math.max(0, currentDisplayIndent - 1);
          const childGutters = connectorDisplayed
            ? [...gutters, { position: connectorPosition, show: !isLast }]
            : gutters;

          // Add children in reverse order for stack
          for (let i = orderedChildren.length - 1; i >= 0; i--) {
            const childIsLast = i === orderedChildren.length - 1;
            stack.push([orderedChildren[i], childIndent, multipleChildren, childIsLast, childGutters, false]);
          }
        }

        return result;
      }

      /**
       * Build ASCII prefix string for tree node.
       */
      function buildTreePrefix(flatNode) {
        const { indent, showConnector, isLast, gutters, isVirtualRootChild, multipleRoots } = flatNode;
        const displayIndent = multipleRoots ? Math.max(0, indent - 1) : indent;
        const connector = showConnector && !isVirtualRootChild ? (isLast ? '└─ ' : '├─ ') : '';
        const connectorPosition = connector ? displayIndent - 1 : -1;

        const totalChars = displayIndent * 3;
        const prefixChars = [];
        for (let i = 0; i < totalChars; i++) {
          const level = Math.floor(i / 3);
          const posInLevel = i % 3;

          const gutter = gutters.find(g => g.position === level);
          if (gutter) {
            // Standard tree semantics: `│` only while more siblings continue
            // below (`show`), space below a `└─`.
            prefixChars.push(posInLevel === 0 && gutter.show ? '│' : ' ');
          } else if (connector && level === connectorPosition) {
            if (posInLevel === 0) {
              prefixChars.push(isLast ? '└' : '├');
            } else if (posInLevel === 1) {
              prefixChars.push('─');
            } else {
              prefixChars.push(' ');
            }
          } else {
            prefixChars.push(' ');
          }
        }
        return prefixChars.join('');
      }

      // ============================================================
      // FILTERING (pure data)
      // ============================================================

      let filterMode = 'default';
      let searchQuery = '';

      function hasTextContent(content) {
        if (typeof content === 'string') return Boolean(canonicalizeMessage(content));
        if (Array.isArray(content)) {
          for (const c of content) {
            if (c.type === 'text' && c.text) {
              if (canonicalizeMessage(c.text)) return true;
            }
          }
        }
        return false;
      }

      function extractContent(content) {
        if (typeof content === 'string') return content;
        if (Array.isArray(content)) {
          return content
            .filter(c => c.type === 'text' && c.text)
            .map(c => c.text)
            .join('');
        }
        return '';
      }

      function getSearchableText(entry, label) {
        const parts = [];
        if (label) parts.push(label);
        const action = compactionEntryLabel(entry);
        if (action) parts.push(action);

        switch (entry.type) {
          case 'message': {
            const msg = entry.message;
            parts.push(msg.role);
            if (msg.content) parts.push(extractContent(msg.content));
            if (msg.role === 'bashExecution' && msg.command) parts.push(msg.command);
            if ((msg.role === 'pythonExecution' || msg.role === 'jsExecution') && msg.code) parts.push(msg.code);
            break;
          }
          case 'custom_message':
            parts.push(entry.customType);
            parts.push(typeof entry.content === 'string' ? entry.content : extractContent(entry.content));
            break;
          case 'compaction':
            parts.push('compaction');
            break;
          case 'branch_summary':
            parts.push('branch summary', entry.summary);
            break;
          case 'model_change':
            parts.push('model', entry.model);
            break;
          case 'thinking_level_change':
            parts.push('thinking', entry.thinkingLevel);
            break;
          case 'mode_change':
            parts.push('mode', entry.mode);
            break;
        }

        return parts.join(' ').toLowerCase();
      }

      /**
       * Filter flat nodes based on current filterMode and searchQuery.
       */
      function filterNodes(flatNodes, currentLeafId) {
        const searchTokens = searchQuery.toLowerCase().split(/\s+/).filter(Boolean);

        return flatNodes.filter(flatNode => {
          const entry = flatNode.node.entry;
          const label = flatNode.node.label;
          const isCurrentLeaf = entry.id === currentLeafId;

          // Always show current leaf
          if (isCurrentLeaf) return true;

          // Hide assistant messages with only tool calls (no text) unless error/aborted
          if (entry.type === 'message' && entry.message.role === 'assistant') {
            const msg = entry.message;
            const hasText = hasTextContent(msg.content);
            const isErrorOrAborted = msg.stopReason && msg.stopReason !== 'stop' && msg.stopReason !== 'toolUse';
            if (!hasText && !isErrorOrAborted) return false;
          }

          // Apply filter mode
          const isSettingsEntry = ['label', 'custom', 'model_change', 'thinking_level_change', 'mode_change', 'ttsr_injection', 'session_init', 'credential_pin'].includes(entry.type) && !(entry.type === 'custom' && compactionEntryLabel(entry));
          let passesFilter = true;

          switch (filterMode) {
            case 'user-only':
              passesFilter = entry.type === 'message' && entry.message.role === 'user';
              break;
            case 'no-tools':
              passesFilter = !isSettingsEntry && !(entry.type === 'message' && entry.message.role === 'toolResult');
              break;
            case 'labeled-only':
              passesFilter = label !== undefined;
              break;
            case 'all':
              passesFilter = true;
              break;
            default: // 'default'
              passesFilter = !isSettingsEntry;
              break;
          }

          if (!passesFilter) return false;

          // Apply search filter
          if (searchTokens.length > 0) {
            const nodeText = getSearchableText(entry, label);
            if (!searchTokens.every(t => nodeText.includes(t))) return false;
          }

          return true;
        });
      }

      // ============================================================
      // TREE DISPLAY TEXT (pure data -> string)
      // ============================================================

      function shortenPath(p) {
        if (typeof p !== 'string') return '';
        if (p.startsWith('/Users/')) {
          const parts = p.split('/');
          if (parts.length > 2) return '~' + p.slice(('/Users/' + parts[2]).length);
        }
        if (p.startsWith('/home/')) {
          const parts = p.split('/');
          if (parts.length > 2) return '~' + p.slice(('/home/' + parts[2]).length);
        }
        return p;
      }

      function formatToolCall(name, args) {
        switch (name) {
          case 'read': {
            const path = shortenPath(String(args.path || args.file_path || ''));
            const offset = args.offset;
            const limit = args.limit;
            let display = path;
            if (offset !== undefined || limit !== undefined) {
              const start = offset ?? 1;
              const end = limit !== undefined ? start + limit - 1 : '';
              display += `:${start}${end ? `-${end}` : ''}`;
            }
            return `[read: ${display}]`;
          }
          case 'write':
            return `[write: ${shortenPath(String(args.path || args.file_path || ''))}]`;
          case 'edit':
            return `[edit: ${shortenPath(String(args.path || args.file_path || ''))}]`;
          case 'bash': {
            const rawCmd = String(args.command || '');
            const cmd = rawCmd.replace(/[\n\t]/g, ' ').trim().slice(0, 50);
            return `[bash: ${cmd}${rawCmd.length > 50 ? '...' : ''}]`;
          }
          case 'search':
          case 'grep':
            return `[grep: /${args.pattern || ''}/ in ${shortenPath(String((args.paths || [args.path || '.']).join(', ')))}]`;
          case 'find':
          case 'glob':
            return `[glob: ${shortenPath(String((args.paths || [args.pattern || '.']).join(', ')))}]`;
          case 'ls':
            return `[ls: ${shortenPath(String(args.path || '.'))}]`;
          default: {
            const argsStr = JSON.stringify(args).slice(0, 40);
            return `[${name}: ${argsStr}${JSON.stringify(args).length > 40 ? '...' : ''}]`;
          }
        }
      }

      function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
      }

      function escapeDoubleQuotedAttribute(value) {
        return value.replace(/[&"]/g, char => char === '&' ? '&amp;' : '&quot;');
      }

      function canonicalizeMessage(text) {
        if (!text) return '';
        const trimmed = text.trim();
        for (let i = 0; i < trimmed.length; i++) {
          const code = trimmed.charCodeAt(i);
          if (code !== 0x2e && code !== 0x2026 && code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
            return trimmed;
          }
        }
        return '';
      }

      /**
       * Truncate string to maxLen chars, append "..." if truncated.
       */
      function truncate(s, maxLen = 100) {
        if (s.length <= maxLen) return s;
        return s.slice(0, maxLen) + '...';
      }

      function normalizeTreeText(s) {
        return s.replace(/[\n\t]/g, ' ').trim();
      }

      /**
       * Get display text for tree node (returns HTML string).
       */
      function getTreeNodeDisplayHtml(entry, label) {
        const labelHtml = label ? `<span class="tree-label">[${escapeHtml(label)}]</span> ` : '';
        const action = compactionEntryLabel(entry);
        if (action && entry.type !== 'compaction' && entry.customType !== 'handoff') {
          return labelHtml + `<span class="tree-compaction">${escapeHtml(action)}</span>`;
        }

        switch (entry.type) {
          case 'message': {
            const msg = entry.message;
            if (msg.role === 'user') {
              const content = truncate(normalizeTreeText(extractContent(msg.content)));
              return labelHtml + `<span class="tree-role-user">user:</span> ${escapeHtml(content)}`;
            }
            if (msg.role === 'developer') {
              const content = truncate(normalizeTreeText(extractContent(msg.content)));
              return labelHtml + `<span class="tree-role-developer">developer:</span> ${escapeHtml(content)}`;
            }
            if (msg.role === 'assistant') {
              const textContent = truncate(normalizeTreeText(extractContent(msg.content)));
              if (textContent) {
                return labelHtml + `<span class="tree-role-assistant">assistant:</span> ${escapeHtml(textContent)}`;
              }
              if (msg.stopReason === 'aborted') {
                return labelHtml + `<span class="tree-role-assistant">assistant:</span> <span class="tree-muted">(aborted)</span>`;
              }
              if (msg.errorMessage) {
                return labelHtml + `<span class="tree-role-assistant">assistant:</span> <span class="tree-error">${escapeHtml(truncate(msg.errorMessage))}</span>`;
              }
              return labelHtml + `<span class="tree-role-assistant">assistant:</span> <span class="tree-muted">(no text)</span>`;
            }
            if (msg.role === 'toolResult') {
              const toolCall = msg.toolCallId ? toolCallMap.get(msg.toolCallId) : null;
              if (toolCall) {
                return labelHtml + `<span class="tree-role-tool">${escapeHtml(formatToolCall(toolCall.name, toolCall.arguments))}</span>`;
              }
              return labelHtml + `<span class="tree-role-tool">[${msg.toolName || 'tool'}]</span>`;
            }
            if (msg.role === 'bashExecution') {
              const cmd = truncate(normalizeTreeText(msg.command || ''));
              return labelHtml + `<span class="tree-role-tool">[bash]:</span> ${escapeHtml(cmd)}`;
            }
            if (msg.role === 'pythonExecution' || msg.role === 'jsExecution') {
              const language = msg.role === 'pythonExecution' ? 'python' : 'js';
              const code = truncate(normalizeTreeText(msg.code || ''));
              return labelHtml + `<span class="tree-role-tool">[${language}]:</span> ${escapeHtml(code)}`;
            }
            return labelHtml + `<span class="tree-muted">[${msg.role}]</span>`;
          }
          case 'compaction':
            return labelHtml + `<span class="tree-compaction">[${escapeHtml(action)}: ${Math.round(entry.tokensBefore/1000)}k tokens]</span>`;
          case 'branch_summary': {
            const summary = truncate(normalizeTreeText(entry.summary || ''));
            return labelHtml + `<span class="tree-branch-summary">[branch summary]:</span> ${escapeHtml(summary)}`;
          }
          case 'custom_message': {
            const content = typeof entry.content === 'string' ? entry.content : extractContent(entry.content);
            return labelHtml + `<span class="tree-custom">[${escapeHtml(action || entry.customType)}]:</span> ${escapeHtml(truncate(normalizeTreeText(content)))}`;
          }
          case 'model_change':
            return labelHtml + `<span class="tree-muted">[model: ${escapeHtml(entry.model)}]</span>`;
          case 'thinking_level_change':
            return labelHtml + `<span class="tree-muted">[thinking: ${entry.thinkingLevel}]</span>`;
          case 'mode_change':
            return labelHtml + `<span class="tree-muted">[mode: ${escapeHtml(entry.mode)}]</span>`;
          default:
            return labelHtml + `<span class="tree-muted">[${entry.type}]</span>`;
        }
      }

      /**
       * Split an OMP interleaved assistant into sidebar text/tool rows.
       * Pi stores those continuations as separate entries; OMP keeps one
       * content array. Do not mutate session entries or parentIds.
       */
      function buildInterleavedAssistantRows(flatNode, toolResultNodes, includeTools) {
        const entry = flatNode.node.entry;
        if (entry.type !== 'message' || entry.message.role !== 'assistant') return null;

        const content = entry.message.content;
        if (!Array.isArray(content)) return null;

        let sawToolCall = false;
        let hasTextAfterToolCall = false;
        for (const block of content) {
          if (block.type === 'toolCall') {
            sawToolCall = true;
          } else if (sawToolCall && block.type === 'text' && block.text && canonicalizeMessage(block.text)) {
            hasTextAfterToolCall = true;
            break;
          }
        }
        if (!hasTextAfterToolCall) return null;

        const rows = [];
        let text = '';
        let textBlockIndex = null;
        let navigationId = entry.id;
        let isFirstAssistantRow = true;
        const flushText = () => {
          const normalized = canonicalizeMessage(text);
          text = '';
          if (!normalized) return;
          rows.push({
            flatNode,
            assistantText: normalized,
            anchorId: assistantBlockDomId(entry.id, textBlockIndex, sessionContext),
            navigationId,
            showLabel: isFirstAssistantRow,
            timelineId: entry.id,
          });
          textBlockIndex = null;
          isFirstAssistantRow = false;
        };

        for (let blockIndex = 0; blockIndex < content.length; blockIndex++) {
          const block = content[blockIndex];
          if (block.type === 'text' && block.text) {
            if (textBlockIndex === null && canonicalizeMessage(block.text)) textBlockIndex = blockIndex;
            text += block.text;
          } else if (block.type === 'toolCall') {
            flushText();
            if (!includeTools) {
              navigationId = entry.id;
              continue;
            }
            const anchorId = assistantBlockDomId(entry.id, blockIndex, sessionContext);
            const resultNode = toolResultNodes.get(block.id);
            if (resultNode) {
              navigationId = resultNode.node.entry.id;
              rows.push({
                flatNode: resultNode,
                anchorId,
                navigationId,
                timelineId: entry.id,
              });
            } else {
              navigationId = entry.id;
              rows.push({
                flatNode,
                assistantToolCall: block,
                anchorId,
                navigationId,
                timelineId: entry.id,
              });
            }
          }
        }
        flushText();

        return rows;
      }

      function projectSidebarRows(filteredNodes, includeTools = true) {
        const toolResultNodes = new Map();
        if (includeTools) {
          for (const flatNode of filteredNodes) {
            const entry = flatNode.node.entry;
            if (entry.type === 'message' && entry.message.role === 'toolResult' && entry.message.toolCallId) {
              toolResultNodes.set(entry.message.toolCallId, flatNode);
            }
          }
        }

        const projectedByAssistantId = new Map();
        const claimedToolResultIds = new Set();
        for (const flatNode of filteredNodes) {
          const rows = buildInterleavedAssistantRows(flatNode, toolResultNodes, includeTools);
          if (!rows) continue;
          projectedByAssistantId.set(flatNode.node.entry.id, rows);
          for (const row of rows) {
            const entry = row.flatNode.node.entry;
            if (entry.type === 'message' && entry.message.role === 'toolResult') {
              claimedToolResultIds.add(entry.id);
            }
          }
        }

        const rows = [];
        for (const flatNode of filteredNodes) {
          const entry = flatNode.node.entry;
          if (!includeTools && entry.type === 'message' && entry.message.role === 'toolResult') continue;
          const projected = projectedByAssistantId.get(entry.id);
          if (projected) {
            rows.push(...projected);
          } else if (!claimedToolResultIds.has(entry.id)) {
            let anchorId;
            if (entry.type === 'message' && entry.message.role === 'toolResult') {
              const toolCall = toolCallMap.get(entry.message.toolCallId);
              if (toolCall) anchorId = assistantBlockDomId(toolCall.entryId, toolCall.blockIndex, sessionContext);
            }
            rows.push({ flatNode, anchorId, navigationId: entry.id });
          }
        }
        return rows;
      }

      // ============================================================
      // TREE RENDERING (DOM manipulation)
      // ============================================================

      let currentLeafId = leafId;
      let currentTargetId = urlTargetId || leafId;
      let currentTargetAnchorId = null;
      let treeRendered = false;

      function renderTree() {
        const tree = buildTree();
        const activePathIds = buildActivePathIds(currentLeafId);
        const flatNodes = flattenTree(tree, activePathIds);
        const filtered = filterNodes(flatNodes, currentLeafId);
        const allSidebarRows = projectSidebarRows(flatNodes);
        const sidebarRows = projectSidebarRows(filtered, filterMode !== 'no-tools');
        const container = document.getElementById('tree-container');
        const activeRowIndex = currentTargetAnchorId
          ? sidebarRows.findIndex(row => row.anchorId === currentTargetAnchorId)
          : -1;
        const activeTimelineId = activeRowIndex >= 0 ? sidebarRows[activeRowIndex].timelineId : undefined;
        // Block-anchor selection uses the projected-row prefix, not parentId
        // ancestry — tool-result chains can be reversed relative to content.
        const isSidebarRowOnPath = (row, rowIndex) => {
          if (activeRowIndex >= 0) {
            if (rowIndex > activeRowIndex) return false;
            if (activeTimelineId && row.timelineId === activeTimelineId) return true;
          }
          const entry = row.flatNode.node.entry;
          return activePathIds.has(row.navigationId || entry.id);
        };

        // Full render only on first call or when filter/search changes
        if (!treeRendered) {
          container.innerHTML = '';

          for (let rowIndex = 0; rowIndex < sidebarRows.length; rowIndex++) {
            const row = sidebarRows[rowIndex];
            const flatNode = row.flatNode;
            const entry = flatNode.node.entry;
            const pathId = row.navigationId || entry.id;
            const isOnPath = isSidebarRowOnPath(row, rowIndex);
            const isTarget = currentTargetAnchorId
              ? row.anchorId === currentTargetAnchorId
              : entry.id === currentTargetId;

            const div = document.createElement('div');
            div.className = 'tree-node';
            if (isOnPath) div.classList.add('in-path');
            if (isTarget) div.classList.add('active');
            div.dataset.id = entry.id;
            div.dataset.pathId = pathId;
            if (row.anchorId) div.dataset.anchorId = row.anchorId;

            const prefix = buildTreePrefix(flatNode);
            const prefixSpan = document.createElement('span');
            prefixSpan.className = 'tree-prefix';
            prefixSpan.textContent = prefix;

            const marker = document.createElement('span');
            marker.className = 'tree-marker';
            marker.textContent = isOnPath ? '•' : ' ';

            const content = document.createElement('span');
            content.className = 'tree-content';
            if (row.assistantText !== undefined) {
              const label = row.showLabel ? flatNode.node.label : undefined;
              const labelHtml = label ? `<span class="tree-label">[${escapeHtml(label)}]</span> ` : '';
              content.innerHTML = labelHtml + `<span class="tree-role-assistant">assistant:</span> ${escapeHtml(truncate(normalizeTreeText(row.assistantText)))}`;
            } else if (row.assistantToolCall) {
              const call = row.assistantToolCall;
              content.innerHTML = `<span class="tree-role-tool">${escapeHtml(formatToolCall(call.name, call.arguments || {}))}</span>`;
            } else {
              content.innerHTML = getTreeNodeDisplayHtml(entry, flatNode.node.label);
            }

            div.tabIndex = 0;
            div.setAttribute('role', 'button');
            div.appendChild(prefixSpan);
            div.appendChild(marker);
            div.appendChild(content);
            const activateNode = (viaKeyboard) => {
              const navId = row.navigationId || entry.id;
              const anchorId = row.anchorId;
              navigateTo(navId, 'target', null, anchorId);
              if (isMobileLayout()) {
                closeSidebar(false);
                const targetEl = document.getElementById(anchorId || `${sessionContext.idPrefix}${navId}`);
                if (targetEl) {
                  if (!targetEl.hasAttribute('tabindex')) targetEl.setAttribute('tabindex', '-1');
                  targetEl.focus?.();
                } else {
                  hamburger?.focus?.();
                }
              } else if (viaKeyboard) {
                const nodes = container.querySelectorAll('.tree-node');
                let targetNode = null;
                for (const n of nodes) {
                  if (anchorId ? n.dataset.anchorId === anchorId : (n.dataset.pathId === pathId && !n.dataset.anchorId)) {
                    targetNode = n;
                    break;
                  }
                }
                if (!targetNode) {
                  for (const n of nodes) {
                    if (n.dataset.pathId === pathId) {
                      targetNode = n;
                      break;
                    }
                  }
                }
                targetNode?.focus?.();
              }
            };
            div.addEventListener('click', () => activateNode(false));
            div.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                activateNode(true);
              }
            });

            container.appendChild(div);
          }

          treeRendered = true;
        } else {
          // Just update markers and classes
          const nodes = container.querySelectorAll('.tree-node');
          for (let rowIndex = 0; rowIndex < nodes.length; rowIndex++) {
            const node = nodes[rowIndex];
            const row = sidebarRows[rowIndex];
            if (!row) continue;
            const id = node.dataset.id;
            const isOnPath = isSidebarRowOnPath(row, rowIndex);
            const isTarget = currentTargetAnchorId
              ? node.dataset.anchorId === currentTargetAnchorId
              : id === currentTargetId;

            node.classList.toggle('in-path', isOnPath);
            node.classList.toggle('active', isTarget);

            const marker = node.querySelector('.tree-marker');
            if (marker) {
              marker.textContent = isOnPath ? '•' : ' ';
            }
          }
        }

        document.getElementById('tree-status').textContent = `${sidebarRows.length} / ${allSidebarRows.length} rows`;

        // Scroll active node into view after layout
        setTimeout(() => {
          const activeNode = container.querySelector('.tree-node.active');
          if (activeNode) {
            activeNode.scrollIntoView({ block: 'nearest' });
          }
        }, 0);
      }

      function forceTreeRerender() {
        treeRendered = false;
        renderTree();
      }

      // ============================================================
      // MESSAGE RENDERING
      // ============================================================

      function formatTokens(count) {
        if (count < 1000) return count.toString();
        if (count < 10000) return (count / 1000).toFixed(1) + 'k';
        if (count < 1000000) return Math.round(count / 1000) + 'k';
        return (count / 1000000).toFixed(1) + 'M';
      }

      function formatTimestamp(ts) {
        if (!ts) return '';
        const date = new Date(ts);
        return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      }

      function replaceTabs(text) {
        return text.replace(/\t/g, '   ');
      }

      function assistantBlockDomId(entryId, blockIndex, sctx) {
        return `${sctx.idPrefix}${entryId}-block-${blockIndex}`;
      }

      function findToolResult(toolCallId, entryList) {
        for (const entry of entryList) {
          if (entry.type === 'message' && entry.message.role === 'toolResult') {
            if (entry.message.toolCallId === toolCallId) {
              return entry.message;
            }
          }
        }
        return null;
      }

      function formatExpandableOutput(text, maxLines, lang) {
        text = replaceTabs(text);
        const lines = text.split('\n');
        const displayLines = lines.slice(0, maxLines);
        const remaining = lines.length - maxLines;

        if (lang) {
          let highlighted;
          try {
            highlighted = hljs.highlight(text, { language: lang }).value;
          } catch {
            highlighted = escapeHtml(text);
          }

          if (remaining > 0) {
            const previewCode = displayLines.join('\n');
            let previewHighlighted;
            try {
              previewHighlighted = hljs.highlight(previewCode, { language: lang }).value;
            } catch {
              previewHighlighted = escapeHtml(previewCode);
            }

            const expandLabel = `... (${remaining} more lines)`;
            return `<div class="tool-output expandable">
              <div class="output-preview"><pre><code class="hljs">${previewHighlighted}</code></pre></div>
              <div class="output-full"><pre><code class="hljs">${highlighted}</code></pre></div>
              <div class="expand-hint" role="button" tabindex="0" aria-expanded="false" data-collapsed-label="${escapeHtml(expandLabel)}" data-expanded-label="Show less">${escapeHtml(expandLabel)}</div></div>`;
          }

          return `<div class="tool-output"><pre><code class="hljs">${highlighted}</code></pre></div>`;
        }

        // Plain text output
        if (remaining > 0) {
          const expandLabel = `... (${remaining} more lines)`;
          let out = '<div class="tool-output expandable">';
          out += '<div class="output-preview">';
          for (const line of displayLines) {
            out += `<div>${escapeHtml(replaceTabs(line))}</div>`;
          }
          out += '</div>';
          out += '<div class="output-full">';
          for (const line of lines) {
            out += `<div>${escapeHtml(replaceTabs(line))}</div>`;
          }
          out += '</div>';
          out += `<div class="expand-hint" role="button" tabindex="0" aria-expanded="false" data-collapsed-label="${escapeHtml(expandLabel)}" data-expanded-label="Show less">${escapeHtml(expandLabel)}</div></div>`;
          return out;
        }

        let out = '<div class="tool-output">';
        for (const line of displayLines) {
          out += `<div>${escapeHtml(replaceTabs(line))}</div>`;
        }
        out += '</div>';
        return out;
      }

      // ============================================================
      // TOOL CALL RENDERING
      // ============================================================
      //
      // Tool calls use the hosted viewer's <omp-tool-view> web component,
      // shared with collab-web.
      // Payloads are handed over via a global store keyed by data-key, which
      // survives innerHTML serialization and cloneNode round trips.

      const TOOL_VIEW_DATA = new Map();
      globalThis.__OMP_TOOL_VIEW_DATA = TOOL_VIEW_DATA;
      let toolViewSeq = 0;

      function renderToolCall(call, sctx, blockId) {
        const result = findToolResult(call.id, sctx.entries);
        const statusClass = result ? (result.isError ? 'error' : 'success') : 'pending';
        const key = 'tv' + (++toolViewSeq);
        TOOL_VIEW_DATA.set(key, {
          name: call.name,
          args: call.arguments || {},
          result: result || undefined,
          host: {
            hasAgent: (id) => !!lookupSubSession(sctx.prefix, id),
            openAgent: (id) => openSubSession(joinKey(sctx.prefix, id)),
          },
        });
        return '<omp-tool-view class="tool-execution ' + statusClass + '" id="' + blockId + '" data-key="' + key + '" open></omp-tool-view>';
      }

      // Session destinations share the transcript tree and renderer. Only one
      // transcript is mounted, so entry IDs may repeat across agents safely.
      function joinKey(prefix, id) {
        return prefix ? prefix + '/' + id : id;
      }

      function lookupSubSession(prefix, id) {
        return subSessions ? subSessions[joinKey(prefix, id)] : undefined;
      }

      const sessionPositions = new Map();

      function sessionUrl(key) {
        const url = new URL(window.location.href);
        if (key) url.searchParams.set('session', key);
        else url.searchParams.delete('session');
        url.searchParams.delete('leafId');
        url.searchParams.delete('targetId');
        return url;
      }

      function updateLocation() {
        const url = sessionUrl(activeSessionKey);
        if (currentLeafId) url.searchParams.set('leafId', currentLeafId);
        if (currentTargetId) url.searchParams.set('targetId', currentTargetId);
        if (currentView === 'trace') url.searchParams.set('view', 'trace');
        else url.searchParams.delete('view');
        if (timelineOpen) url.searchParams.set('timeline', 'open');
        else url.searchParams.delete('timeline');
        try { history.replaceState(null, '', url); } catch {}
      }

      function renderSessionList() {
        const list = document.getElementById('session-list');
        list.replaceChildren();
        const sessions = [['', { agentId: 'Main session', entries: data.entries }], ...Object.entries(subSessions || {})];
        document.getElementById('session-count').textContent = sessions.length;
        for (const [key, session] of sessions) {
          const link = document.createElement('a');
          link.className = 'session-link';
          link.href = sessionUrl(key).href;
          link.dataset.session = key;
          link.style.setProperty('--depth', Math.min(key ? key.split('/').length : 0, 6));
          link.title = key || 'Main session';
          const name = document.createElement('span');
          name.className = 'session-name';
          name.textContent = session.agentId;
          const meta = document.createElement('span');
          meta.className = 'session-meta';
          meta.textContent = session.aborted ? 'Stopped' : String(session.entries.filter(e => e.type === 'message').length);
          link.append(name, meta);
          link.addEventListener('click', event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            switchSession(key);
            setView('transcript');
            closeSidebar();
          });
          list.appendChild(link);
        }
      }

      function switchSession(key, targetId = null, requestedLeafId = null) {
        const session = key ? subSessions?.[key] : data;
        if (!session) return;
        sessionPositions.set(activeSessionKey, { leafId: currentLeafId, scrollTop: document.getElementById('content').scrollTop });
        activeSessionKey = key;
        header = session.header;
        entries = session.entries;
        leafId = session.leafId || entries.at(-1)?.id || null;
        sessionContext = { entries, prefix: key, idPrefix: 'entry-' };
        indexSession();
        entryCache.clear();
        TOOL_VIEW_DATA.clear();
        globalStats = computeStats(entries);
        treeRendered = false;
        searchQuery = '';
        searchInput.value = '';
        const saved = sessionPositions.get(key);
        const requested = requestedLeafId || saved?.leafId || leafId;
        let destination = byId.has(requested) ? requested : leafId;
        let anchorId = null;
        // Tool results render inside their originating assistant card.
        const target = byId.get(targetId);
        if (target?.type === 'message' && target.message.role === 'toolResult') {
          const call = toolCallMap.get(target.message.toolCallId);
          if (call) anchorId = assistantBlockDomId(call.entryId, call.blockIndex, sessionContext);
        }
        if (targetId && byId.has(targetId) && !buildActivePathIds(destination).has(targetId)) destination = targetId;
        navigateTo(destination, targetId ? 'target' : 'none', targetId, anchorId);
        if (!targetId) document.getElementById('content').scrollTop = saved?.scrollTop || 0;
        document.querySelectorAll('.session-link').forEach(link => {
          if (link.dataset.session === key) link.setAttribute('aria-current', 'page');
          else link.removeAttribute('aria-current');
        });
        updateLocation();
      }

      function openSubSession(key) {
        switchSession(key);
        setView('transcript');
        closeSidebar();
      }


      /**
       * Build a shareable URL for a specific message.
       * URL format: base?gistId&leafId=<leafId>&targetId=<entryId>
       */
      function buildShareUrl(entryId) {
        // Check for injected base URL (used when loaded in iframe via srcdoc)
        const baseUrlMeta = document.querySelector('meta[name="pi-share-base-url"]');
        const baseUrl = baseUrlMeta ? baseUrlMeta.content : window.location.href.split('?')[0];

        const url = new URL(window.location.href);
        // Find the gist ID (first query param without value, e.g., ?abc123)
        const gistId = Array.from(url.searchParams.keys()).find(k => !url.searchParams.get(k));

        // Build the share URL
        const params = new URLSearchParams();
        params.set('leafId', currentLeafId);
        params.set('targetId', entryId);
        if (activeSessionKey) params.set('session', activeSessionKey);

        // If we have an injected base URL (iframe context), use it directly
        if (baseUrlMeta) {
          return `${baseUrl}&${params.toString()}`;
        }

        // Otherwise build from current location (direct file access)
        url.search = gistId ? `?${gistId}&${params.toString()}` : `?${params.toString()}`;
        return url.toString();
      }

      /**
       * Copy text to clipboard with visual feedback.
       * Uses navigator.clipboard with fallback to execCommand for HTTP contexts.
       */
      async function copyToClipboard(text, button) {
        let success = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            success = true;
          }
        } catch {
          // Clipboard API failed, try fallback
        }

        // Fallback for HTTP or when Clipboard API is unavailable
        if (!success) {
          try {
            const textarea = document.createElement('textarea');
            textarea.value = text;
            textarea.style.position = 'fixed';
            textarea.style.opacity = '0';
            document.body.appendChild(textarea);
            textarea.select();
            success = document.execCommand('copy');
            document.body.removeChild(textarea);
          } catch {
          }
        }

        if (success && button) {
          const originalHtml = button.innerHTML;
          button.innerHTML = '✓';
          button.classList.add('copied');
          setTimeout(() => {
            button.innerHTML = originalHtml;
            button.classList.remove('copied');
          }, 1500);
        }
      }

      /**
       * Render the copy-link button HTML for a message.
       */
      function renderCopyLinkButton(entryId) {
        return `<button type="button" class="copy-link-btn" data-entry-id="${entryId}" title="Copy link to this message" aria-label="Copy link to this message">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
            <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
          </svg>
        </button>`;
      }

      function renderMessageContent(content) {
        let images = '';
        let text = content;
        if (Array.isArray(content)) {
          const textBlocks = [];
          for (const block of content) {
            if (block.type === 'image') {
              const src = escapeDoubleQuotedAttribute(`data:${block.mimeType};base64,${block.data}`);
              images += `<img src="${src}" class="message-image" alt="User attachment" tabindex="0" role="button" />`;
            } else if (block.type === 'text') {
              textBlocks.push(block.text);
            }
          }
          text = textBlocks.join('\n');
        }

        let html = images ? `<div class="message-images">${images}</div>` : '';
        if (text.trim()) {
          html += `<div class="markdown-content">${safeMarkedParse(text)}</div>`;
        }
        return html;
      }

      function renderEntry(entry, sctx) {
        const ts = formatTimestamp(entry.timestamp);
        const tsHtml = ts ? `<div class="message-timestamp">${ts}</div>` : '';
        const entryId = `${sctx.idPrefix}${entry.id}`;
        // Share links target main-session entries only; overlays skip them.
        const copyBtnHtml = sctx.prefix === '' ? renderCopyLinkButton(entry.id) : '';

        if (entry.type === 'message') {
          const msg = entry.message;

          if (msg.role === 'user') {
            return `<div class="user-message" id="${entryId}">${copyBtnHtml}${tsHtml}${renderMessageContent(msg.content)}</div>`;
          }

          if (msg.role === 'developer') {
            let html = `<div class="user-message developer-message" id="${entryId}">${copyBtnHtml}${tsHtml}`;
            const content = msg.content;
            const text = typeof content === 'string' ? content :
              content.filter(c => c.type === 'text').map(c => c.text).join('\n');
            if (text.trim()) {
              html += `<div class="markdown-content">${safeMarkedParse(text)}</div>`;
            }
            html += '</div>';
            return html;
          }

          if (msg.role === 'assistant') {
            let html = `<div class="assistant-message" id="${entryId}">${copyBtnHtml}${tsHtml}`;

            // Walk message.content once. Do not bucket blocks by type.
            for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex++) {
              const block = msg.content[blockIndex];
              const blockId = assistantBlockDomId(entry.id, blockIndex, sctx);
              // Narration is prose for the user that the provider returned as thinking.
              const answerText = block.type === 'text' ? block.text : block.type === 'thinking' && block.narration ? block.thinking : undefined;
              if (answerText !== undefined) {
                const canon = canonicalizeMessage(answerText);
                if (canon) {
                  html += `<div class="assistant-text markdown-content" id="${blockId}">${safeMarkedParse(answerText)}</div>`;
                }
              } else if (block.type === 'thinking') {
                const thinking = canonicalizeMessage(block.thinking);
                if (!thinking) continue;
                html += `<div class="thinking-block" id="${blockId}">
                  <div class="thinking-text">${escapeHtml(thinking)}</div>
                  <div class="thinking-collapsed">Thinking ...</div>
                </div>`;
              } else if (block.type === 'image') {
                html += `<div class="message-images" id="${blockId}"><img src="data:${block.mimeType};base64,${block.data}" class="message-image" alt="Assistant attachment" tabindex="0" role="button" /></div>`;
              } else if (block.type === 'toolCall') {
                html += renderToolCall(block, sctx, blockId);
              }
            }

            if (msg.stopReason === 'aborted') {
              html += '<div class="error-text">Aborted</div>';
            } else if (msg.stopReason === 'error') {
              html += `<div class="error-text">Error: ${escapeHtml(msg.errorMessage || 'Unknown error')}</div>`;
            }

            html += '</div>';
            return html;
          }

          if (msg.role === 'bashExecution') {
            const isError = msg.cancelled || (msg.exitCode !== 0 && msg.exitCode !== null);
            let html = `<div class="tool-execution ${isError ? 'error' : 'success'}" id="${entryId}">${tsHtml}`;
            html += `<div class="tool-command">$ ${escapeHtml(msg.command)}</div>`;
            if (msg.output) html += formatExpandableOutput(msg.output, 10);
            if (msg.cancelled) {
              html += '<div style="color: var(--warning)">(cancelled)</div>';
            } else if (msg.exitCode !== 0 && msg.exitCode !== null) {
              html += `<div style="color: var(--error)">(exit ${msg.exitCode})</div>`;
            }
            html += '</div>';
            return html;
          }

          if (msg.role === 'pythonExecution' || msg.role === 'jsExecution') {
            const hasFailed = msg.exitCode != null && msg.exitCode !== 0;
            const isError = msg.cancelled || hasFailed;
            let html = `<div class="tool-execution ${isError ? 'error' : 'success'}" id="${entryId}">${tsHtml}`;
            html += `<div class="tool-command">$ ${escapeHtml(msg.code)}</div>`;
            if (msg.output) html += formatExpandableOutput(msg.output, 10);
            if (msg.cancelled) {
              html += '<div style="color: var(--warning)">(cancelled)</div>';
            } else if (hasFailed) {
              html += `<div style="color: var(--error)">(exit ${msg.exitCode})</div>`;
            }
            html += '</div>';
            return html;
          }

          if (msg.role === 'toolResult') return '';
        }

        if (entry.type === 'model_change') {
          const html = `<div class="model-change" id="${entryId}">${tsHtml}Switched to model: <span class="model-name">${escapeHtml(entry.model)}</span></div>`;
          return html;
        }

        if (entry.type === 'thinking_level_change') {
          const html = `<div class="thinking-change" id="${entryId}">${tsHtml}Thinking level: <span class="thinking-level">${escapeHtml(entry.thinkingLevel)}</span></div>`;
          return html;
        }


        const action = compactionEntryLabel(entry);
        if (entry.type === 'compaction') {
          const before = `${entry.tokensBefore.toLocaleString()} tokens before compaction`;
          return `<div class="compaction" id="${entryId}">
            <div class="compaction-label" role="button" tabindex="0" aria-expanded="false">[${escapeHtml(action)}]</div>
            <div class="compaction-collapsed">${before}</div>
            <div class="compaction-content"><strong>${before}</strong>\n\n${escapeHtml(entry.summary)}</div>
          </div>`;
        }

        if (entry.type === 'branch_summary') {
          return `<div class="branch-summary" id="${entryId}">${tsHtml}
            <div class="branch-summary-header">Branch Summary</div>
            <div class="markdown-content">${safeMarkedParse(entry.summary)}</div>
          </div>`;
        }

        if (action && entry.customType !== 'handoff' && (entry.type === 'custom' || entry.display)) {
          return `<div class="hook-message" id="${entryId}">${tsHtml}
            <div class="hook-type">${escapeHtml(action)}</div>
          </div>`;
        }
        if (entry.type === 'custom_message' && entry.display) {
          return `<div class="hook-message" id="${entryId}">${tsHtml}
            <div class="hook-type">[${escapeHtml(action || entry.customType)}]</div>
            ${renderMessageContent(entry.content)}
          </div>`;
        }

        return '';
      }

      // ============================================================
      // HEADER / STATS
      // ============================================================

      function computeStats(entryList) {
        let userMessages = 0, developerMessages = 0, assistantMessages = 0, toolResults = 0;
        let customMessages = 0, compactions = 0, branchSummaries = 0, toolCalls = 0;
        const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        const models = new Set();

        for (const entry of entryList) {
          if (entry.type === 'message') {
            const msg = entry.message;
            if (msg.role === 'user') userMessages++;
            if (msg.role === 'developer') developerMessages++;
            if (msg.role === 'assistant') {
              assistantMessages++;
              if (msg.model) models.add(msg.provider ? `${msg.provider}/${msg.model}` : msg.model);
              if (msg.usage) {
                tokens.input += msg.usage.input || 0;
                tokens.output += msg.usage.output || 0;
                tokens.cacheRead += msg.usage.cacheRead || 0;
                tokens.cacheWrite += msg.usage.cacheWrite || 0;
                if (msg.usage.cost) {
                  cost.input += msg.usage.cost.input || 0;
                  cost.output += msg.usage.cost.output || 0;
                  cost.cacheRead += msg.usage.cost.cacheRead || 0;
                  cost.cacheWrite += msg.usage.cost.cacheWrite || 0;
                }
              }
              toolCalls += msg.content.filter(c => c.type === 'toolCall').length;
            }
            if (msg.role === 'toolResult') toolResults++;
          } else if (entry.type === 'compaction') {
            compactions++;
          } else if (entry.type === 'branch_summary') {
            branchSummaries++;
          } else if (entry.type === 'custom_message') {
            customMessages++;
          }
        }

        return { userMessages, developerMessages, assistantMessages, toolResults, customMessages, compactions, branchSummaries, toolCalls, tokens, cost, models: Array.from(models) };
      }

      let globalStats = computeStats(entries);

      function renderHeader() {
        const title = header?.title || (activeSessionKey ? subSessions[activeSessionKey].agentId : 'Session transcript');
        document.title = `${title} · omp`;
        const totalCost = globalStats.cost.input + globalStats.cost.output + globalStats.cost.cacheRead + globalStats.cost.cacheWrite;

        const tokenParts = [];
        if (globalStats.tokens.input) tokenParts.push(`↑${formatTokens(globalStats.tokens.input)}`);
        if (globalStats.tokens.output) tokenParts.push(`↓${formatTokens(globalStats.tokens.output)}`);
        if (globalStats.tokens.cacheRead) tokenParts.push(`R${formatTokens(globalStats.tokens.cacheRead)}`);
        if (globalStats.tokens.cacheWrite) tokenParts.push(`W${formatTokens(globalStats.tokens.cacheWrite)}`);

        const msgParts = [];
        if (globalStats.userMessages) msgParts.push(`${globalStats.userMessages} user`);
        if (globalStats.developerMessages) msgParts.push(`${globalStats.developerMessages} developer`);
        if (globalStats.assistantMessages) msgParts.push(`${globalStats.assistantMessages} assistant`);
        if (globalStats.toolResults) msgParts.push(`${globalStats.toolResults} tool results`);
        if (globalStats.customMessages) msgParts.push(`${globalStats.customMessages} custom`);
        if (globalStats.compactions) msgParts.push(`${globalStats.compactions} compactions`);
        if (globalStats.branchSummaries) msgParts.push(`${globalStats.branchSummaries} branch summaries`);

        let html = `
          <div class="header">
            <div class="session-eyebrow">${escapeHtml(activeSessionKey || 'Main session')}</div>
            <h1>${escapeHtml(title)}</h1>
            <div class="help-bar">${escapeHtml(shortenPath(header?.cwd || ''))} · T thinking · O tool output</div>
            <div class="header-info">
              <div class="info-item"><span class="info-label">Date:</span><span class="info-value">${header?.timestamp ? new Date(header.timestamp).toLocaleString() : 'unknown'}</span></div>
              <div class="info-item"><span class="info-label">Models:</span><span class="info-value">${escapeHtml(globalStats.models.join(', ') || 'unknown')}</span></div>
              <div class="info-item"><span class="info-label">Messages:</span><span class="info-value">${msgParts.join(', ') || '0'}</span></div>
              <div class="info-item"><span class="info-label">Tool Calls:</span><span class="info-value">${globalStats.toolCalls}</span></div>
              <div class="info-item"><span class="info-label">Tokens:</span><span class="info-value">${tokenParts.join(' ') || '0'}</span></div>
              <div class="info-item"><span class="info-label">Cost:</span><span class="info-value">$${totalCost.toFixed(3)}</span></div>
            </div>
          </div>`;

        if (!activeSessionKey && systemPrompt) {
          html += `<div class="system-prompt">
            <div class="system-prompt-header">System Prompt</div>
            <div class="system-prompt-content">${escapeHtml(systemPrompt)}</div>
          </div>`;
        }

        if (!activeSessionKey && tools && tools.length > 0) {
          const namesHtml = tools.map(t => `<span class="tool-name-chip">${escapeHtml(t.name)}</span>`).join('');
          const fullHtml = tools.map(t => `<div class="tool-item"><span class="tool-item-name">${escapeHtml(t.name)}</span> - <span class="tool-item-desc">${escapeHtml(t.description)}</span></div>`).join('');
          html += `<div class="tools-list collapsed">
            <div class="tools-header" role="button" tabindex="0" aria-expanded="false">Available Tools (${tools.length})</div>
            <div class="tools-collapsed">${namesHtml}</div>
            <div class="tools-content">${fullHtml}</div>
          </div>`;
        }

        return html;
      }

      // ============================================================
      // NAVIGATION
      // ============================================================

      // Cache for rendered entry DOM nodes
      const entryCache = new Map();

      function renderEntryToNode(entry, sctx) {
        if (entryCache.has(entry.id)) {
          return entryCache.get(entry.id).cloneNode(true);
        }

        // Render to HTML string, then parse to node
        const html = renderEntry(entry, sctx);
        if (!html) return null;

        const template = document.createElement('template');
        template.innerHTML = html;
        const node = template.content.firstElementChild;

        // Cache the node
        if (node) {
          entryCache.set(entry.id, node.cloneNode(true));
        }
        return node;
      }

      function navigateTo(targetId, scrollMode = 'target', scrollToEntryId = null, scrollTargetDomId = null) {
        setView('transcript');
        const leafChanged = currentLeafId !== targetId;
        currentLeafId = targetId;
        currentTargetId = scrollToEntryId || targetId;
        currentTargetAnchorId = scrollTargetDomId;
        const path = getPath(targetId);
        updateLocation();

        if (leafChanged) {
          forceTreeRerender();
        } else {
          renderTree();
        }

        document.getElementById('header-container').innerHTML = renderHeader();

        // Build messages using cached DOM nodes
        const messagesEl = document.getElementById('messages');
        const fragment = document.createDocumentFragment();

        const renderContext = sessionContext;
        for (const entry of path) {
          const node = renderEntryToNode(entry, sessionContext);
          if (node) {
            fragment.appendChild(node);
          }
        }

        messagesEl.innerHTML = '';
        messagesEl.appendChild(fragment);
        if (!messagesEl.firstChild) {
          const empty = document.createElement('p');
          empty.className = 'empty-session';
          empty.textContent = 'This session has no transcript messages.';
          messagesEl.appendChild(empty);
        }

        // Attach click handlers for copy-link buttons
        messagesEl.querySelectorAll('.copy-link-btn').forEach(btn => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const entryId = btn.dataset.entryId;
            const shareUrl = buildShareUrl(entryId);
            copyToClipboard(shareUrl, btn);
          });
        });

        // Attach copy buttons to markdown code blocks
        messagesEl.querySelectorAll('.markdown-content pre').forEach(pre => {
          if (pre.querySelector('.code-copy-btn')) return;
          const codeEl = pre.querySelector('code');
          if (!codeEl) return;
          const copyBtn = document.createElement('button');
          copyBtn.type = 'button';
          copyBtn.className = 'code-copy-btn';
          copyBtn.setAttribute('aria-label', 'Copy code');
          copyBtn.textContent = 'Copy';
          copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            copyToClipboard(codeEl.textContent || '', copyBtn);
          });
          pre.appendChild(copyBtn);
        });

        // Use setTimeout(0) to ensure DOM is fully laid out before scrolling
        setTimeout(() => {
          const content = document.getElementById('content');
          if (scrollMode === 'bottom') {
            content.scrollTop = content.scrollHeight;
          } else if (scrollMode === 'target') {
            const scrollTargetId = scrollToEntryId || targetId;
            if (sessionContext !== renderContext) return;
            const targetEl = document.getElementById(scrollTargetDomId || `${renderContext.idPrefix}${scrollTargetId}`);
            if (targetEl) {
              targetEl.scrollIntoView({ block: 'center' });
              if (scrollToEntryId) {
                targetEl.classList.add('highlight');
                setTimeout(() => targetEl.classList.remove('highlight'), 2000);
              }
            }
          }
        }, 0);
      }

      // ============================================================
      // INITIALIZATION
      // ============================================================

      // Escape HTML tags in text (but not code blocks)
      function escapeHtmlTags(text) {
        return text.replace(/<(?=[a-zA-Z\/])/g, '&lt;');
      }

      // Configure marked with syntax highlighting and HTML escaping for text
      marked.use({
        breaks: true,
        gfm: true,
        renderer: {
          // Code blocks: syntax highlight, no HTML escaping
          code(token) {
            const code = token.text;
            const lang = token.lang;
            let highlighted;
            if (lang && hljs.getLanguage(lang)) {
              try {
                highlighted = hljs.highlight(code, { language: lang }).value;
              } catch {
                highlighted = escapeHtml(code);
              }
            } else {
              // Auto-detect language if not specified
              try {
                highlighted = hljs.highlightAuto(code).value;
              } catch {
                highlighted = escapeHtml(code);
              }
            }
            return `<pre><code class="hljs">${highlighted}</code></pre>`;
          },
          // Text content: escape HTML tags
          text(token) {
            if (token.tokens) return this.parser.parseInline(token.tokens);
            return token.escaped ? token.text : escapeHtmlTags(escapeHtml(token.text));
          },
          // Inline code: escape HTML
          codespan(token) {
            return `<code>${escapeHtml(token.text)}</code>`;
          }
        }
      });

      // Simple marked parse (escaping handled in renderers)
      function safeMarkedParse(text) {
        return marked.parse(text);
      }

      // Search input
      const searchInput = document.getElementById('tree-search');
      searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value;
        forceTreeRerender();
      });

      // Filter buttons
      document.querySelectorAll('.filter-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          document.querySelectorAll('.filter-btn').forEach(b => {
            const isActive = b === btn;
            b.classList.toggle('active', isActive);
            b.setAttribute('aria-pressed', String(isActive));
          });
          filterMode = btn.dataset.filter;
          forceTreeRerender();
        });
      });

      // Sidebar toggle
      const sidebar = document.getElementById('sidebar');
      const overlay = document.getElementById('sidebar-overlay');
      const hamburger = document.getElementById('hamburger');
      const sidebarResizer = document.getElementById('sidebar-resizer');
      const SIDEBAR_WIDTH_STORAGE_KEY = 'omp-export:sidebar-width';
      const MIN_CONTENT_WIDTH = 320;

      function isMobileLayout() {
        return window.matchMedia('(max-width: 900px)').matches;
      }

      function getSidebarBounds() {
        const rootStyles = getComputedStyle(document.documentElement);
        const minWidth = parseFloat(rootStyles.getPropertyValue('--sidebar-min-width')) || 240;
        const maxWidth = parseFloat(rootStyles.getPropertyValue('--sidebar-max-width')) || 840;
        const viewportMaxWidth = window.innerWidth - MIN_CONTENT_WIDTH;
        return {
          minWidth,
          maxWidth: Math.max(minWidth, Math.min(maxWidth, viewportMaxWidth))
        };
      }

      function clampSidebarWidth(width, bounds = getSidebarBounds()) {
        return Math.max(bounds.minWidth, Math.min(bounds.maxWidth, width));
      }

      function applySidebarWidth(width) {
        const bounds = getSidebarBounds();
        const clamped = Math.round(clampSidebarWidth(width, bounds));
        document.documentElement.style.setProperty('--sidebar-width', `${clamped}px`);
        if (sidebarResizer) {
          sidebarResizer.setAttribute('aria-valuenow', String(clamped));
          sidebarResizer.setAttribute('aria-valuemin', String(Math.round(bounds.minWidth)));
          sidebarResizer.setAttribute('aria-valuemax', String(Math.round(bounds.maxWidth)));
        }
      }

      function loadSidebarWidth() {
        try {
          const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
          if (raw === null) return null;
          const width = Number(raw);
          return Number.isFinite(width) ? width : null;
        } catch {
          return null;
        }
      }

      function saveSidebarWidth(width) {
        try {
          localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(Math.round(clampSidebarWidth(width))));
        } catch {
          // Ignore storage failures (e.g. private browsing restrictions)
        }
      }

      function setupSidebarResize() {
        const savedWidth = loadSidebarWidth();
        if (savedWidth !== null) {
          applySidebarWidth(savedWidth);
        }

        if (!sidebarResizer) return;

        let cleanupDrag = null;

        const stopDrag = (pointerId) => {
          if (cleanupDrag) {
            cleanupDrag(pointerId);
            cleanupDrag = null;
          }
        };

        sidebarResizer.addEventListener('pointerdown', (e) => {
          if (isMobileLayout()) return;

          e.preventDefault();
          const startX = e.clientX;
          const startWidth = sidebar.getBoundingClientRect().width;
          document.body.classList.add('sidebar-resizing');
          sidebarResizer.setPointerCapture?.(e.pointerId);

          const onPointerMove = (event) => {
            applySidebarWidth(startWidth + (event.clientX - startX));
          };

          cleanupDrag = (pointerIdToRelease) => {
            document.body.classList.remove('sidebar-resizing');
            sidebarResizer.releasePointerCapture?.(pointerIdToRelease);
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', onPointerUp);
            window.removeEventListener('pointercancel', onPointerCancel);
            saveSidebarWidth(sidebar.getBoundingClientRect().width);
          };

          const onPointerUp = (event) => stopDrag(event.pointerId);
          const onPointerCancel = (event) => stopDrag(event.pointerId);

          window.addEventListener('pointermove', onPointerMove);
          window.addEventListener('pointerup', onPointerUp);
          window.addEventListener('pointercancel', onPointerCancel);
        });

        sidebarResizer.addEventListener('dblclick', () => {
          if (isMobileLayout()) return;
          applySidebarWidth(280);
          saveSidebarWidth(280);
        });

        sidebarResizer.addEventListener('keydown', (e) => {
          if (isMobileLayout()) return;
          const step = e.shiftKey ? 48 : 16;
          const current = parseFloat(sidebarResizer.getAttribute('aria-valuenow')) || 280;
          const { minWidth, maxWidth } = getSidebarBounds();
          let next = null;
          if (e.key === 'ArrowLeft') next = current - step;
          else if (e.key === 'ArrowRight') next = current + step;
          else if (e.key === 'Home') next = minWidth;
          else if (e.key === 'End') next = maxWidth;
          else if (e.key === 'Enter' || e.key === '0') next = 280;
          if (next !== null) {
            e.preventDefault();
            applySidebarWidth(next);
            saveSidebarWidth(next);
          }
        });

        window.addEventListener('resize', () => {
          if (isMobileLayout()) {
            syncModalInert();
            return;
          }
          if (sidebar.classList.contains('open')) closeSidebar(false);
          else syncModalInert();
          applySidebarWidth(sidebar.getBoundingClientRect().width);
        });
      }

      setupSidebarResize();

      const sidebarCloseBtn = document.getElementById('sidebar-close');
      const skipLink = document.querySelector('.skip-link');
      const topbar = document.querySelector('.topbar');
      const workspace = document.getElementById('workspace');
      const imageModal = document.getElementById('image-modal');
      const modalImage = document.getElementById('modal-image');
      const imageModalClose = document.getElementById('image-modal-close');
      let lastSidebarTrigger = null;
      let lastImageTrigger = null;

      const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

      function setInert(el, value) {
        if (!el) return;
        el.inert = value;
        if (value) el.setAttribute('inert', '');
        else el.removeAttribute('inert');
      }

      function syncModalInert() {
        const modalOpen = Boolean(imageModal?.classList.contains('open'));
        const mobileLayout = isMobileLayout();
        const drawerOpen = sidebar.classList.contains('open') && mobileLayout;
        const closedMobileDrawer = mobileLayout && !sidebar.classList.contains('open');
        setInert(skipLink, modalOpen || drawerOpen);
        setInert(topbar, modalOpen || drawerOpen);
        setInert(sidebarResizer, modalOpen || drawerOpen);
        setInert(workspace, modalOpen || drawerOpen);
        setInert(sidebar, modalOpen || closedMobileDrawer);
      }

      syncModalInert();

      function getFocusableElements(root) {
        if (!root) return [];
        return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter(el => {
          if (el.hidden || el.closest('[hidden], [inert]')) return false;
          const style = getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden';
        });
      }

      function trapFocusInContainer(e, container) {
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !container.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !container.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }

      const openSidebar = () => {
        lastSidebarTrigger = document.activeElement || hamburger;
        sidebar.classList.add('open');
        overlay.classList.add('open');
        sidebar.setAttribute('role', 'dialog');
        sidebar.setAttribute('aria-modal', 'true');
        hamburger.setAttribute('aria-expanded', 'true');
        syncModalInert();
        sidebarCloseBtn?.focus?.();
      };

      const closeSidebar = (restoreFocus = false) => {
        const wasOpen = sidebar.classList.contains('open');
        sidebar.classList.remove('open');
        overlay.classList.remove('open');
        sidebar.removeAttribute('role');
        sidebar.removeAttribute('aria-modal');
        hamburger.setAttribute('aria-expanded', 'false');
        syncModalInert();
        if (restoreFocus && wasOpen && isMobileLayout()) {
          (lastSidebarTrigger || hamburger)?.focus?.();
        }
        lastSidebarTrigger = null;
      };

      hamburger.addEventListener('click', () => {
        if (sidebar.classList.contains('open')) closeSidebar(true);
        else openSidebar();
      });

      overlay.addEventListener('click', () => closeSidebar(true));
      sidebarCloseBtn?.addEventListener('click', () => closeSidebar(true));

      // Image modal with focus management
      const openImageModal = (src, alt, triggerEl) => {
        if (!imageModal || !modalImage) return;
        lastImageTrigger = triggerEl || document.activeElement;
        modalImage.src = src;
        modalImage.alt = alt || 'Expanded attachment';
        imageModal.classList.add('open');
        imageModal.setAttribute('aria-hidden', 'false');
        syncModalInert();
        imageModalClose?.focus?.();
      };

      const closeImageModal = () => {
        if (!imageModal || !imageModal.classList.contains('open')) return;
        imageModal.classList.remove('open');
        imageModal.setAttribute('aria-hidden', 'true');
        if (modalImage) modalImage.src = '';
        syncModalInert();
        lastImageTrigger?.focus?.();
        lastImageTrigger = null;
      };

      imageModalClose?.addEventListener('click', closeImageModal);
      imageModal?.addEventListener('click', (e) => {
        if (e.target === imageModal) closeImageModal();
      });

      function findDirectChild(container, className) {
        for (const child of container.children) {
          if (child.classList.contains(className)) return child;
        }
        return null;
      }

      function setDisclosureExpanded(container, expanded) {
        if (!container) return;
        if (container.classList.contains('tool-output') && container.classList.contains('expandable')) {
          container.classList.toggle('expanded', expanded);
          const hint = findDirectChild(container, 'expand-hint');
          if (hint) {
            hint.setAttribute('aria-expanded', String(expanded));
            const label = expanded ? hint.dataset.expandedLabel : hint.dataset.collapsedLabel;
            if (label) hint.textContent = label;
          }
        } else if (container.classList.contains('compaction')) {
          container.classList.toggle('expanded', expanded);
          const label = findDirectChild(container, 'compaction-label');
          if (label) label.setAttribute('aria-expanded', String(expanded));
        } else if (container.classList.contains('tools-list')) {
          container.classList.toggle('collapsed', !expanded);
          const headerEl = findDirectChild(container, 'tools-header');
          if (headerEl) headerEl.setAttribute('aria-expanded', String(expanded));
        }
      }

      function toggleDisclosureContainer(container) {
        if (!container) return;
        if (container.classList.contains('tools-list')) {
          setDisclosureExpanded(container, container.classList.contains('collapsed'));
        } else {
          setDisclosureExpanded(container, !container.classList.contains('expanded'));
        }
      }

      const contentEl = document.getElementById('content');
      contentEl?.addEventListener('click', (e) => {
        const img = e.target?.closest?.('.message-image');
        if (img) {
          openImageModal(img.src, img.alt, img);
          return;
        }
        const expandHint = e.target?.closest?.('.expand-hint');
        if (expandHint && expandHint.parentElement?.classList?.contains('expandable')) {
          toggleDisclosureContainer(expandHint.parentElement);
          return;
        }
        const compactionTrigger = e.target?.closest?.('.compaction-label, .compaction-collapsed');
        if (compactionTrigger && compactionTrigger.parentElement?.classList?.contains('compaction')) {
          toggleDisclosureContainer(compactionTrigger.parentElement);
          return;
        }
        const toolsTrigger = e.target?.closest?.('.tools-header, .tools-collapsed');
        if (toolsTrigger && toolsTrigger.parentElement?.classList?.contains('tools-list')) {
          toggleDisclosureContainer(toolsTrigger.parentElement);
        }
      });
      contentEl?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const target = e.target;
        if (!target) return;
        if (target.classList?.contains('message-image')) {
          e.preventDefault();
          openImageModal(target.src, target.alt, target);
        } else if (target.classList?.contains('expand-hint') && target.parentElement?.classList?.contains('expandable')) {
          e.preventDefault();
          toggleDisclosureContainer(target.parentElement);
        } else if (target.classList?.contains('compaction-label') && target.parentElement?.classList?.contains('compaction')) {
          e.preventDefault();
          toggleDisclosureContainer(target.parentElement);
        } else if (target.classList?.contains('tools-header') && target.parentElement?.classList?.contains('tools-list')) {
          e.preventDefault();
          toggleDisclosureContainer(target.parentElement);
        }
      });

      // Toggle states
      let thinkingExpanded = false;
      let toolOutputsExpanded = false;

      const toggleThinking = () => {
        thinkingExpanded = !thinkingExpanded;
        document.querySelectorAll('.thinking-text').forEach(el => {
          el.style.display = thinkingExpanded ? 'block' : 'none';
        });
        document.querySelectorAll('.thinking-collapsed').forEach(el => {
          el.style.display = thinkingExpanded ? 'none' : 'block';
        });
      };

      const toggleToolOutputs = () => {
        toolOutputsExpanded = !toolOutputsExpanded;
        document.querySelectorAll('.tool-output.expandable').forEach(el => {
          setDisclosureExpanded(el, toolOutputsExpanded);
        });
        document.querySelectorAll('.compaction').forEach(el => {
          setDisclosureExpanded(el, toolOutputsExpanded);
        });
      };

      // Keyboard shortcuts
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Tab') {
          if (imageModal?.classList.contains('open')) {
            trapFocusInContainer(e, imageModal);
            return;
          }
          if (sidebar.classList.contains('open') && isMobileLayout()) {
            trapFocusInContainer(e, sidebar);
            return;
          }
        }
        if (e.key === 'Escape') {
          if (e.defaultPrevented || e.composedPath().some(node => node.tagName === 'OMP-SESSION-TRACE')) return;
          if (imageModal?.classList.contains('open')) {
            e.preventDefault();
            closeImageModal();
            return;
          }
          if (sidebar.classList.contains('open')) {
            e.preventDefault();
            closeSidebar(true);
            return;
          }
          if (e.target?.matches('input, textarea, [contenteditable="true"]')) return;
          if (currentView === 'trace' || timelineOpen) {
            setView('transcript');
            setTimelineOpen(false);
            return;
          }
          searchInput.value = '';
          searchQuery = '';
          navigateTo(leafId, 'bottom');
        }
        if (e.key === 't' || e.key === 'T' || e.key === 'o' || e.key === 'O') {
          // Skip when typing in the sidebar search (or any other editable target)
          // so the chord can't fire on a user's letter input. Avoid Ctrl/Cmd-based
          // chords entirely — every major browser reserves Ctrl+T (new tab) and
          // Ctrl+O (open file), so the shortcut would never reach the page.
          if (e.defaultPrevented || e.composedPath().some(node => node.tagName === 'OMP-SESSION-TRACE')) return;
          const t = e.target;
          const editable =
            t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
          if (editable) return;
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          e.preventDefault();
          if (e.key === 't' || e.key === 'T') toggleThinking();
          else toggleToolOutputs();
        }
      });

      // The same embedded snapshot drives both transcript navigation and trace inspection.
      const tracePanel = document.getElementById('trace-panel');
      const traceBody = document.getElementById('trace-body');
      const traceElement = document.querySelector('omp-session-trace');
      const timelineToggle = document.getElementById('timeline-toggle');
      const traceExpand = document.getElementById('trace-expand');
      let currentView = 'transcript';
      let timelineOpen = urlParams.get('timeline') === 'open';

      function setTimelineOpen(open) {
        timelineOpen = open;
        traceBody.hidden = currentView !== 'trace' && !open;
        timelineToggle.setAttribute('aria-expanded', String(!traceBody.hidden));
        updateLocation();
      }

      function setView(view) {
        currentView = trace && view === 'trace' ? 'trace' : 'transcript';
        const full = currentView === 'trace';
        document.getElementById('content').hidden = full;
        document.getElementById('workspace').classList.toggle('trace-view', full);
        document.getElementById('transcript-tab').setAttribute('aria-pressed', String(!full));
        document.getElementById('trace-tab').setAttribute('aria-pressed', String(full));
        traceElement.setAttribute('view', full ? 'full' : 'timeline');
        traceExpand.textContent = full ? 'Back to transcript' : 'Open trace view';
        timelineToggle.disabled = full;
        setTimelineOpen(timelineOpen);
      }

      if (trace) {
        traceElement.sessionData = data;
        tracePanel.hidden = false;
        document.getElementById('trace-tab').hidden = false;
        document.getElementById('trace-summary').textContent =
          `${trace.summary.requests} calls · ${trace.summary.toolCalls} tools · ${trace.summary.subagents} agents`;
      }
      timelineToggle.addEventListener('click', () => setTimelineOpen(!timelineOpen));
      traceExpand.addEventListener('click', () => setView(currentView === 'trace' ? 'transcript' : 'trace'));
      document.getElementById('transcript-tab').addEventListener('click', () => setView('transcript'));
      document.getElementById('trace-tab').addEventListener('click', () => setView('trace'));
      document.getElementById('home-link').addEventListener('click', event => {
        event.preventDefault();
        switchSession('');
        setView('transcript');
      });
      traceElement.addEventListener('trace-navigate', event => {
        const { trackId, entryId } = event.detail;
        setView('transcript');
        switchSession(trackId === 'main' ? '' : trackId, entryId);
      });

      renderSessionList();
      switchSession(subSessions?.[urlParams.get('session')] ? urlParams.get('session') : '', urlTargetId, urlLeafId);
      setView(urlParams.get('view'));
      } // end bootSession

      function showLoadError(err) {
        const messages = document.getElementById('messages');
        if (!messages) return;
        const div = document.createElement('div');
        div.className = 'share-load-error';
        div.textContent = 'Failed to load session: ' + (err && err.message ? err.message : String(err));
        messages.appendChild(div);
      }

      const pending = window.__OMP_SESSION_DATA__;
      if (pending && typeof pending.then === 'function') {
        pending.then(bootSession, showLoadError);
      } else {
        const base64 = document.getElementById('session-data').textContent;
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        bootSession(JSON.parse(new TextDecoder('utf-8').decode(bytes)));
      }
    })();

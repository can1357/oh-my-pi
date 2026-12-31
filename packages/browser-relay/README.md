# @oh-my-pi/browser-relay

The **omp** extension puts omp in the Chrome side panel. It also lets omp's Eval `browser` API drive **your existing Chrome tabs** — logged-in sessions included — without relaunching Chrome with `--remote-debugging-port`.

The extension's native host binds an OS-assigned loopback port and publishes it for local terminal clients to discover. The relay translates CDP to `chrome.debugger`.

Sidebar-owned chats carry browser commands on the same native messaging port as chat. Their native host gives omp a per-chat loopback CDP endpoint on an OS-assigned port. Existing terminal sessions joined through collab keep their own browser configuration.

## Setup

1. Run `omp browser-relay install` to write the omp extension and register its native host. If no supported Chromium profile has the extension yet, omp adds it to the last-used Chrome profile and restarts Chrome if it was running. To install into another browser instead — Chrome Beta, Dev or Canary, Chromium, Brave or Helium — name it in `browser.relayBrowser` first (for example, `omp config set browser.relayBrowser helium`). Use `--profile <dir>` (for example, `--profile "Profile 1"`) to install into and report on that profile even if the extension is already loaded elsewhere. If unattended installation is unavailable (or with `--no-chrome`), open `chrome://extensions` in the intended profile, turn on Developer mode, choose _Load unpacked_, and select the printed directory. The files are also available as `omp-browser-relay-extension.zip` in GitHub releases; the CLI install is still needed to register the native host for new panel sessions.
2. Click omp in the toolbar or press Cmd+E (Ctrl+E outside macOS) to open the panel. Start a new session in a directory or attach to a terminal session that is hosting a collab room (`/collab`, or set `collab.autoStart` to `control`). The panel can send screenshots and element picks, record workflows with Teach, and schedule saved shortcuts even while the panel is closed. A panel session's browser is your Chrome alone: every tab Eval's `browser.open` opens (subagents' included) appears in your window, and omp never starts a browser of its own there.
3. To drive Chrome from Eval outside the panel, opt in one of two ways:
   - **Per call** — pass `app: "relay"` to `browser.open(...)` in Eval. Works without any setting and persists nothing: the configured default for every other call and session stays whatever it already was.
   - **As the default** — `omp config set browser.relay true` makes the relay the default for **every top-level session using this profile, in every project** (project-level settings, `PI_BROWSER_RELAY`, and an explicit `app` choice still take precedence). Any such session's ordinary `browser.open(...)` call will then drive your real browser, including `omp -p` runs and other background sessions you aren't watching; without `target` such a call opens its own background tab in your logged-in profile. Subagents skip the default (and `PI_BROWSER_RELAY=1`) and reach the relay only with `app: "relay"`.

That's it: nothing needs starting. The relay is up whenever Chrome runs with the extension, and the extension badge shows **on** while it is. A relay served by an older omp keeps running across `omp update`; the first browser call from a newer omp asks it to restart, and Chrome starts the next native host from the installed omp. To drive your browser from omp on another machine, forward the discovered local port with SSH and set `browser.relayUrl` on the remote machine.

`target` borrows a specific tab by target ID or URL/title substring; without it, omp opens its own tab in the background, leaving your selected tab and focus alone, and closes it when the omp tab is closed. Tabs omp is **actively driving** are gathered into a per-window **"omp" tab group** (cyan) — released when omp lets go of the tab and dissolved on disconnect; the rest of your tabs, pinned tabs, popup windows, tabs in your own groups, and tabs you drag out are left alone.

### Updates

After that, updates need no action. omp keeps registered folders current: `omp update`, the first launch of a new version or rebuilt source checkout, `install`, and `omp browser-relay sync` all rewrite them. Each write asks the running relay to recheck. When the extension runs a different build from the one in its folder, the relay reloads it once it is idle. A relay newer than the extension also rewrites the folder itself. Chrome keeps the extension's ID, settings and _Allow access to file URLs_ through the reload because the ID comes from the folder path; the manifest deliberately carries no `key`. Run `omp browser-relay install --dir <folder>` once for any custom unpacked directory that isn't registered yet. That also adds the folder's ID to the native host's allowed origins.

## Development

- `bun run build` (after `bun install --frozen-lockfile` at the repository root) bundles the extension into `dist/extension/`, zips it for GitHub releases, and regenerates the CLI's embedded copy, `packages/coding-agent/src/tools/browser/relay/extension.generated.json`.
- That copy is generated, not committed. `bun install` (root `prepare`) writes it for source checkouts; run `bun run gen:relay-extension` after changing the extension, and the next `omp` launch rewrites registered extension folders. Binary and npm builds embed a fresh build themselves. A checkout without it still starts; only `omp browser-relay install`/`sync` fail, naming the command.
- `bun scripts/smoke.ts [relay-url] [target-substring]` — end-to-end smoke replicating omp's supervisor + tab-worker double-connection pattern against a live relay.

## Limitations

- `chrome://`, DevTools, Web Store, and other-extension pages are not attachable and are hidden from the agent.
- Chrome shows its "is debugging this browser" infobar while any tab is attached; dismissing it detaches that tab until it navigates again. `omp browser-relay chill` (macOS and Linux) restarts Chrome, or the browser `browser.relayBrowser` names, with `--silent-debugger-extension-api`, which hides the infobar, and restores its tabs; it gives up rather than force-quit a browser held open by a "Leave site?" dialog.
- A tab with DevTools open can't be attached (one debugger per tab — the constraint the relay multiplexes around for its own clients).
- Chrome refuses the debugger in a tab while another extension's frame, such as a password manager's inline menu, is in it. In a tab omp drives, the extension empties and hides that frame so omp can continue; your other tabs keep theirs. The call that ran into the frame, or a later one on that tab, names the extension and the frame's page, so the agent can tell you what was hidden.
- An extension that signs the user in can ask omp to stay out of a tab: `chrome.runtime.sendMessage(ompExtensionId, { omp: "yieldTab", tabId })`. omp detaches, removes its overlay, answers `{ ok: true }`, and refuses the tab until it closes, also after its worker restarts. The extension should still check with `chrome.debugger.getTargets()` that nothing else is attached.
- Anything that can reach the relay port can drive your logged-in browser. The relay binds loopback only.

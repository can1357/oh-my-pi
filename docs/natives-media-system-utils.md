# Natives media + system utilities

This document covers the media/system/conversion exports in `@oh-my-pi/pi-natives`: audio capture/playback and live WebRTC media, terminal SIXEL conversion, SVG rasterization, snapcompact PNG rendering, HTML/PDF conversion, clipboard access, token counting, DeviceCheck, macOS appearance/power helpers, and work profiling.

## Implementation files

- `crates/natives/src/audio.rs`
- `crates/natives/src/live.rs`
- `crates/voice/src/audio.rs` and `crates/voice/src/live.rs` (media engines behind the N-API adapters)
- `crates/natives/src/snapcompact.rs`
- `crates/natives/src/sixel.rs`
- `crates/natives/src/svg.rs`
- `crates/natives/src/pdf.rs`
- `crates/natives/src/web.rs`
- `crates/web/` (the `omp-web` reader engine)
- `crates/natives/src/clipboard.rs`
- `crates/natives/src/tokens.rs`
- `crates/natives/src/utok/` (embedded tokenizer implementation and vocabularies)
- `crates/natives/src/devicecheck.rs`
- `crates/natives/src/appearance.rs`
- `crates/natives/src/power.rs`
- `crates/natives/src/prof.rs`
- `crates/natives/src/task.rs`
- `packages/natives/native/index.d.ts`

There is no native `PhotonImage` class or `image.rs` in the addon. General-purpose image processing stays in `Bun.Image`; the native image surface supplies SIXEL encoding/decoding, bounded SVG rasterization, and snapcompact frame rendering. Filesystem isolation is a separate subsystem.

## JS API ↔ Rust export/module mapping

| JS export                                               | Rust N-API export              | Rust module      |
| ------------------------------------------------------- | ------------------------------ | ---------------- |
| `AudioCapture.open(sampleRate, cb)`                     | `AudioCapture::open`           | `audio.rs`       |
| `new AudioPlayback(sampleRate)`                         | `AudioPlayback`                | `audio.rs`       |
| `new LiveWebRtcPeer(...)`                               | `LiveWebRtcPeer`               | `live.rs`        |
| `encodeSixel(bytes, width, height, backgroundRgb)`      | `encode_sixel`                 | `sixel.rs`       |
| `encodeSixelAsync(bytes, width, height, backgroundRgb)` | `encode_sixel_async`           | `sixel.rs`       |
| `decodeSixelToPng(bytes)`                               | `decode_sixel_to_png`          | `sixel.rs`       |
| `rasterizeSvg(bytes, maxWidth, maxHeight)`              | `rasterize_svg`                | `svg.rs`         |
| `pdfToMarkdown(bytes)`                                  | `pdf_to_markdown`              | `pdf.rs`         |
| `renderSnapcompactPng(text, options)`                   | `render_snapcompact_png`       | `snapcompact.rs` |
| `snapcompactSupportedChars(font, chars)`                | `snapcompact_supported_chars`  | `snapcompact.rs` |
| `renderHtml(html, options?)`                            | `render_html`                  | `web.rs`         |
| `new Reader(options?)`                                  | `Reader`                       | `web.rs`         |
| `copyToClipboard(text)`                                 | `copy_to_clipboard`            | `clipboard.rs`   |
| `readImageFromClipboard()`                              | `read_image_from_clipboard`    | `clipboard.rs`   |
| `countTokens(input, encoding?)`                         | `count_tokens`                 | `tokens.rs`      |
| `detectMacOSAppearance()`                               | `detect_macos_appearance`      | `appearance.rs`  |
| `MacAppearanceObserver.start(cb)`                       | `MacAppearanceObserver::start` | `appearance.rs`  |
| `PowerAssertion.start(options?)`                        | `PowerAssertion::start`        | `power.rs`       |
| `getWorkProfile(lastSeconds)`                           | `get_work_profile`             | `prof.rs`        |
| `deviceCheckGenerateToken()`                            | `device_check_generate_token`  | `devicecheck.rs` |

## Data format boundaries and conversions

### Audio and live WebRTC

- `AudioCapture.open(sampleRate, callback)` starts opening the default microphone off the JS thread and returns an `AudioCaptureOpening`: `wait()` resolves with the `AudioCapture`, which delivers low-latency mono `Float32Array` PCM chunks at the requested logical rate; `cancel()` stops waiting, releases `callback`, and closes a microphone the OS opens later. Opens run one at a time, since the OS can hold one indefinitely (macOS behind an unanswered permission prompt). `stop()` immediately releases capture.
- `AudioPlayback(sampleRate)` opens the default speaker. `write(samples)` queues mono `Float32Array` PCM in order; `setGain(gain)` changes render-time gain even for queued samples; `end()` drains and closes, while `stop()` discards queued audio immediately.
- `LiveWebRtcPeer(onEvent, onLevel, onFailure)` owns a WebRTC peer for Codex live media. `createOffer()` returns SDP, `acceptAnswer(sdp)` applies the remote answer, and `waitForOpen(timeoutMs?)` waits for the `oai-events` data channel (default 20 seconds). `pushAudio(samples)` accepts 16 kHz mono PCM with a bounded queue; muted input and input that would overflow the queue are dropped. `setMuted()` controls transmission and discards partial muted frames; `close()` asynchronously tears down media, data channel, peer, and playback.
- The N-API modules adapt callbacks/buffers; device discovery, conversion, playback, WebRTC, and Opus media live in `omp-voice`. The TypeScript host owns authenticated signaling and sideband protocol handling.

### SIXEL image encoding (`sixel`)

- **JS input boundary**: `Uint8Array` containing encoded image bytes, target pixel dimensions, and a required terminal-background RGB number packed as `0xRRGGBB`.
- **Validation boundary**: target width and height must be greater than zero; `backgroundRgb` must fit in 24 bits (`0x000000` through `0xffffff`).
- **Rust decode boundary**: format is guessed with `ImageReader::with_guessed_format()`, then decoded to `DynamicImage`.
- **Resize boundary**: Lanczos3 resampling runs only when source dimensions differ from `targetWidthPx`/`targetHeightPx`. Alpha-bearing images are converted to RGBA8 and premultiplied in place before filtering; opaque formats retain their native-format resize path.
- **Compositing boundary**: after resizing, premultiplied RGB is composited against `backgroundRgb` without applying alpha again. Unscaled images retain straight-alpha blending. Partially transparent output pixels become opaque before palette quantization; fully transparent pixels remain transparent.
- **Output boundary**: `encodeSixel(...)` returns a SIXEL escape string synchronously. `encodeSixelAsync(...)` performs the same conversion on the native blocking pool and returns `Promise<string>`.

The configured `image` features enable PNG, JPEG, WebP, GIF, and BMP decoding. Invalid target dimensions (`0` width or height) fail with `Target SIXEL dimensions must be greater than zero`; an out-of-range RGB value fails with `SIXEL background must be a packed 24-bit RGB color`. Re-encode when the terminal background RGB changes.

`decodeSixelToPng(bytes)` synchronously converts one SIXEL control string into PNG bytes. It preflights raster declarations, repeats, and row advances before decoding, then checks the decoded dimensions again. Limits are 20 MiB input/output, 8192 pixels per edge, and 4,194,304 decoded pixels; malformed or oversized input throws.

### SVG rasterization

`rasterizeSvg(bytes, maxWidthPx, maxHeightPx)` accepts SVG/SVGZ and returns PNG bytes from `task::blocking("svg.rasterize", (), ...)`. It preserves aspect ratio, never upscales, and fits the intrinsic image within the supplied bounds. Bounds must be positive and their product must not exceed 16,777,216 pixels. File-backed image references are disabled; embedded data URLs remain supported. System fonts are loaded once. Invalid input, allocation, and PNG encoding failures reject; there is no timeout/signal option.

### PDF conversion

`pdfToMarkdown(bytes)` copies the input before dispatching `task::blocking("pdf.to_markdown", (), ...)`. `pdf-inspector` extracts Markdown with page numbers and returns `{ markdown, title?, pageCount, pagesNeedingOcr, hasEncodingIssues }`. OCR page numbers are one-indexed; the function reports pages needing OCR rather than performing OCR. Missing Markdown is accepted as an empty string only when OCR pages were identified; otherwise it rejects. Parse/conversion errors reject with `PDF conversion failed: ...`; there is no timeout/signal option.

### Snapcompact PNG rendering

`renderSnapcompactPng(text, options)` renders pre-normalized text on a bounded bitmap and asynchronously returns a **base64-encoded PNG string**. The N-API transport type is `Latin1String`, but the string contains base64 text rather than raw one-byte PNG data; base64-decode it before treating the result as PNG bytes. `options.size` is required and must be `1..16384`; optional controls include `font`, `cellWidth`, `cellHeight`, `variant`, `lineRepeat`, `stretch`, and `columns`. Fonts are `"5x8"` (default), `"6x12"`, `"8x13"`, `"8x8"`, and `"silver"`; variants are `"sent"` (default) and `"bw"`; columns are `1` (default) or `2`. Output height hugs used rows and overflowing input is ignored. `U+000E`/`U+000F` toggle dim-gray ink without consuming cells. `snapcompactSupportedChars(font, chars)` preserves supported glyphs and renderer control characters.

### HTML conversion (`renderHtml`, `Reader`)

The reader engine lives in the pure `omp-web` crate (`crates/web`) and is bound
through `crates/natives/src/web.rs`; it performs no network access.

- **JS input boundary**: `renderHtml(html, options?)` accepts an HTML `string`
  plus optional `{ format?: "markdown" | "text"; mode?: "auto" | "full"; hidden?: "drop" | "reachable" | "all"; images?: boolean; width?: number; baseUrl?: string }`.
- **Rust conversion boundary**: rendering is scheduled on the native blocking
  pool through `omp-web`; there is no timeout/abort option on this export.
- **Output boundary**: Markdown or plain text `string` promise.

Conversion behavior:

- `format` defaults to `markdown`; `mode` defaults to `auto`, the reader that
  selects the main content and removes boilerplate. `full` renders the whole
  document instead.
- `hidden` defaults to `drop`: hidden content is dropped unless `reachable` or
  `all` are requested.
- `images` defaults to `true`; `width` defaults to `250` for the plain-text
  writer and is ignored by the Markdown writer.
- `baseUrl` resolves relative links and image sources.

The Markdown writer emits ATX headings, paragraphs with collapsed whitespace,
strong/emphasis/code/del/sub/sup, links resolved against `baseUrl` (dropping
`javascript:`), nested and ordered lists, blockquotes, `pre`/`code` with a
class-derived language, `hr`, `br`, definition lists, and GFM tables for
rectangular inline-cell tables; layout tables are flattened to blocks. The
plain-text writer reproduces `lynx -dump -nolist -width <width>` layout (UTF-8,
default styles) without embedding Lynx source or implementing its interactive
browser, network access, alternate charsets, or style sheets.

`new Reader(options?)` drives the same engine over a URL as a sans-I/O state
machine. `open(url)` and `resolve(response)` return `fetch`, `browse`, or `done`
steps carrying `{ url, method, headers, body, maxBytes, purpose }` requests or a
page/blob/failed output; the TypeScript host performs the HTTP request or the
headless-browser load and resolves each step. The engine owns user-agent
retries, bot-wall and JavaScript-shell verdicts, charset decoding, payload
classification, `Refresh` and meta refresh, Markdown alternates,
`Accept: text/markdown` negotiation, llms.txt and feed candidates,
linked-document fallback, embedded data for shells, selection, writing, and
judging.

### Clipboard (`clipboard`)

- `copyToClipboard(text)` is a synchronous native call using `arboard::Clipboard::set_text`. On Linux a single process-lifetime `Clipboard` instance is kept alive (X11/Wayland selection ownership); macOS/Windows use a transient instance per call.
- `readImageFromClipboard()` runs in `task::blocking("clipboard.read_image", (), ...)`.
- Image read returns `null`/`undefined` when `arboard` reports `ContentNotAvailable`.
- Successful image read converts clipboard RGBA data into PNG bytes and returns `{ data: Uint8Array, mimeType: "image/png" }`.
- On Windows, an operational `arboard` image-read error triggers a raw `CF_DIB` decoding fallback for bitmap layouts such as those produced by Qt screenshot tools. If fallback fails, the original image-read error is retained.
- Clipboard access or image encoding failures reject/throw as native errors.

There is no current `packages/natives` TS wrapper that emits OSC52, handles Termux, or suppresses native clipboard failures. Any best-effort clipboard policy must live in consumers.

### Tokens (`tokens`)

- `countTokens(input, encoding?)` accepts a single string or an array of strings.
- Arrays return one aggregate token count. Batches of at least 16 strings use Rayon when the global pool is available; smaller batches count serially.
- Default encoding is `O200kBase`. Other exports are `Cl100kBase`, `ClaudeV3`, `ClaudeV47`, `ClaudeV5`, `ClaudeV5Sonnet`, `Qwen3`, `DeepSeekV3`, `KimiK2`, `Glm5`, `Qwen2`, `MiniMax`, `Llama4`, and `Jev`.
- `tokens.rs` dispatches to the embedded `utok` tokenizer using JS UTF-16 input directly. Vocabularies are decoded on first use and reused.
- Counts measure content, not wire-protocol framing. BPE encodings use ordinary encoding without special-token handling; Claude counts exclude fixed per-message frames.

To add a counter for a model without a published tokenizer, see [How to implement token counting for foreign models](./token-counting-for-foreign-models.md).

### DeviceCheck

`deviceCheckGenerateToken()` runs on the blocking pool and returns `{ supported, tokenBase64?, error?, latencyMs }`. On macOS, the token callback wait is capped at one second; this is not an end-to-end promise deadline. The helper requires a GUI login session before calling DeviceCheck. Unsupported platforms return `{ supported: false, latencyMs: 0 }`; unsupported devices and generation failures are reported in the result rather than requiring a token to be present.

### macOS appearance and cross-platform power helpers

- `detectMacOSAppearance()` returns `"dark"`, `"light"`, or `null` on non-macOS.
- `MacAppearanceObserver.start(callback)` returns a handle with `stop()`; on macOS it reports the initial appearance, then changes via distributed notifications plus a 2-second polling fallback, deduplicating repeated values. On non-macOS it is a no-op observer.
- `PowerAssertion.start(options?)` returns a handle with idempotent `stop()` and drop-time release. It uses IOKit on macOS, login1 `block` inhibition on Linux (`"sleep"` for `idle`/`system` — which prevents suspend without blocking screen lock/DPMS and can also block manual suspend and lid-close paths that honor sleep inhibitors while held, falling back to `"idle"` when polkit denies `"sleep"` outside a local seat; `display` adds best-effort `"idle"` and `ScreenSaver` inhibition), and thread-affine execution state on Windows. Before systemd 257, logind ignores your own `sleep` lock, so a suspend timer run as you (such as swayidle's `systemctl suspend`) still suspends. Unsupported platforms receive a no-op handle.
- Options are `{ reason?, idle?, system?, user?, display? }`; the default reason is `"omp agent session"`. If no boolean is true, idle-sleep prevention is enabled even when `idle: false` was supplied. `user` is macOS-only. Linux login1 sleep-inhibitor failures reject, while display-only `login1` `"idle"` and `ScreenSaver` failures are soft.

### Work profiling (`prof`)

- **Collection boundary**: profiling samples are produced by `profile_region(tag)` guards, including those in `task::blocking`, `task::blocking_mapped`, and `task::future`.
- **Storage format**: fixed-size circular buffer (`MAX_SAMPLES = 10_000`) storing stack path, duration, and timestamp.
- **Output boundary**: `getWorkProfile(lastSeconds)` returns:
   - `folded`: folded-stack text (flamegraph input)
   - `summary`: markdown table summary
   - `svg`: optional flamegraph SVG
   - `totalMs`, `sampleCount`

## Lifecycle and state transitions

### SIXEL lifecycle

1. `encodeSixel(bytes, targetWidthPx, targetHeightPx, backgroundRgb)` validates target dimensions and the packed 24-bit background RGB.
2. Rust guesses and decodes the encoded image.
3. When resizing an alpha-bearing image, RGB is premultiplied in place in an RGBA8 buffer, including clearing hidden colors in fully transparent pixels.
4. Lanczos3 resizes the premultiplied image to the target dimensions. Opaque formats resize without premultiplication; unscaled images skip both steps.
5. The terminal background is composited into partial-alpha pixels without multiplying coverage twice. Fully transparent pixels remain transparent.
6. The composited pixels are encoded with `icy_sixel::sixel_encode`, and the SIXEL escape string is returned synchronously.

`encodeSixelAsync(bytes, targetWidthPx, targetHeightPx, backgroundRgb)` runs the same lifecycle on the native blocking pool and resolves with the escape string.

Failure transitions (the synchronous form throws; the asynchronous form rejects):

- Format detection/decode failure fails the conversion.
- Invalid target dimensions fail the conversion.
- Out-of-range background RGB fails with `SIXEL background must be a packed 24-bit RGB color`.
- SIXEL encoding failure fails with `Failed to encode SIXEL: ...`.

### HTML lifecycle

1. `renderHtml(html, options)` schedules a render on the native blocking pool.
2. Rendering runs with defaulted options (`format=markdown`, `mode=auto`, `hidden=drop`, `images=true`, `width=250`) unless specified.
3. `mode=auto` runs one reader behaviour: it selects the main content and removes boilerplate. `mode=full` renders everything visible.
4. The Markdown writer owns rendering and normalization; the plain-text writer owns Lynx-style layout.
5. Returns a Markdown or plain-text string (empty when the selected mode finds no content).

### Clipboard lifecycle

- Text copy calls `set_text` synchronously; macOS/Windows construct a transient `arboard::Clipboard` per call, while Linux initializes one process-lifetime instance on first copy and reuses it.
- Image read constructs an `arboard::Clipboard`, calls `get_image`, encodes PNG on success, maps `ContentNotAvailable` to `None`, and tries the Windows raw-DIB fallback before rejecting other image-read errors.

### Work profiling lifecycle

1. No explicit start: profiling is active when task helpers execute.
2. Every instrumented task scope records one sample on guard drop.
3. Samples overwrite oldest entries after buffer capacity is reached.
4. `getWorkProfile(lastSeconds)` reads a time window and derives folded/summary/svg artifacts.

Failure transitions:

- SVG generation failure is soft (`svg` omitted/undefined), while folded and summary still return.
- Empty sample windows return empty folded data and no SVG, not an error.

## Unsupported operations and error propagation

### SIXEL

- Unsupported or corrupted image input is a strict failure.
- Invalid SIXEL target dimensions are a strict failure.
- Invalid packed background RGB is a strict failure.
- No JS fallback path is exposed by the natives package.

### HTML

- `renderHtml` returns the best-effort rendering for the selected mode; an empty string means the mode found no content.
- Option omission is defaulting, not failure.
- `Reader` reports transport failures, walls, and JavaScript shells as output steps rather than throwing.

### Clipboard

- Text copy is strict at the native API surface.
- Image read distinguishes "no image" (`null`/`undefined`) from operational failure (rejection).

### Work profiling

- Retrieval is strict for the function call itself.
- Flamegraph SVG generation is nullable/optional.
- Buffer truncation is expected ring-buffer behavior.

## Platform caveats

- Clipboard access depends on OS/session support exposed through `arboard`.
- macOS appearance and power helpers intentionally return no-op/null behavior on unsupported platforms.
- ProjFS is not exposed by this media/system native utility surface. Isolation backend selection, including any ProjFS support, lives in the separate `iso` subsystem.

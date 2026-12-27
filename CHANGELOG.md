# Changelog

All notable changes to wxwright are documented here.
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [Semantic Versioning](https://semver.org/).

This project had no git history when the changelog was normalized (2026-09-25),
so earlier entries describe the feature set as it stood rather than an
invent­ed commit timeline. `docs/` is the source of truth for the current spec.

## [Unreleased]

## [0.19.0] - 2026-12-27

### Added
- **WeChat official scan-to-sync service (`services/wxwright-sync/`).** A standalone,
  zero-dependency Node >= 18 service implementing WeChat Open Platform third-party
  authorization: encrypted ticket/component token/pre-auth-code handling, admin
  QR binding, authorizer token refresh, HTML-to-draft sync with remote image
  upload, freepublish for certified accounts, encrypted passive replies for the
  network-wide release check, SSRF-guarded image downloads, and a session-protected
  workbench. Comes with a mock WeChat server and 16 end-to-end assertions; only
  qualification and server configuration remain before going live (see its
  `docs/资质与配置清单.md`).
- **Shared design system (`DESIGN.md`, `design/tokens.css`, `design/primitives.css`).**
  An AI-executable design contract modelled on DeepSeek Harness and ZCode:
  three token layers (static / semantic alias / component specific), one
  `--ds-ui-font-size` scale, 4px geometry, CJK-aware monospace stack, reversible
  light/dark themes, and reusable primitives plus a three-column AppFrame.
  Both the desktop UI and the sync workbench consume the same tokens; governance
  tests keep the desktop copy in sync and freeze the legacy literal-color
  baseline so no new ad-hoc colors can land.
- **Sync workbench completeness.** Markdown-to-WeChat-HTML conversion through
  the wxwright engine (`WXWRIGHT_CLI`, with `WXWRIGHT_MP_DISABLE=1` so conversion
  never uploads local images to the user's MP library), visible sync warnings,
  asynchronous publish-status polling (`freepublish/get`), and draft-box
  list/get/update/delete. End-to-end mock suite now has 21 assertions.

- **Sync service credential encryption and content guardrails.** Authorizer
  `accessToken`/`refreshToken` are now stored as AES-256-GCM ciphertext
  (`src/secretbox.js`, key = scrypt(ADMIN_PASSWORD, per-state salt)); legacy
  plaintext state migrates on startup. `/api/sync` rejects HTML over 2MB,
  strips scripts/event handlers/`javascript:` URLs with a warning, and when
  `WXWRIGHT_CLI` is configured runs an independent compliance check: blocking
  violations return 409 and require an explicit `force: true` (recorded on the
  sync record). Login rate limiting ignores `X-Forwarded-For` unless
  `TRUST_PROXY=1`; CLI config isolation also covers Unix `XDG_CONFIG_HOME`.
- **`wxwright convert --json` now emits `content_html`** - the unwrapped body
  fragment that belongs in a WeChat draft (MCP already sent this fragment; the
  CLI only exposed the preview document with `<head>`/`<meta>` and the 677px
  preview wrapper, which `validate` correctly rejects as blocking R-1.4).
  The sync service prefers `content_html` and falls back to stripping the
  preview wrapper from old CLI output.
- **CI covers the sync service.** `ci.yml` runs `node --check` over
  `services/wxwright-sync` JS (src/public/test) and `node test/run-tests.js`
  on ubuntu (26 assertions, zero dependencies).

### Changed
- **Legacy literal colors are gone.** All 21 remaining hex literals in
  `gui/ui/styles.css` were migrated to tokens (semantic aliases for states and
  a `--ds-specific-device-*` palette for the device preview chrome);
  `design/legacy-hex-baseline.txt` is retired and the governance test now
  requires zero literal colors across functional CSS.
- **READMEs tell the truth about publishing.** All three READMEs gained a
  "Publishing capability and boundaries (verified Dec 2026)" table and a link
  to `DESIGN.md` plus the `services/wxwright-sync/` boundary note; the
  top-line slogan no longer claims direct publishing everywhere.
- **Unified responsive dialog and card widths.** Every dialog, login card,
  settings/help/MCP modal and toast now resolves to one token
  (`--ds-dialog-w-responsive`, 560px capped to viewport minus 32px), and every
  content card to `--ds-surface-w-responsive` (960px capped to container).
  Desktop `.modal` / `.modal-sm` / `.modal-lg` and the sync workbench share the
  same formula; ad-hoc widths and `@media` width overrides were removed.
  DESIGN.md section 2.1 makes this an enforced design-system constraint.
- **Design-system deduplication.** Removed a 95-line duplicated CSS block from
  the desktop stylesheet, extracted shared DOM primitives (`btn`, `navRow`,
  `kvField`, `emptyRow`) in the sync workbench, and converted the workbench API
  dispatcher to a table-driven route list. Browser acceptance now checks both
  desktop (560px) and narrow-viewport (448px at 480px wide) dialog geometry.

### Fixed
- **Release collection and `latest.json` ignore Tauri's `linuxdeploy*.AppImage`
  tooling.** The wildcard `*.AppImage` matched the downloaded bundler helpers
  left in the bundle tree, failing `make-latest-json.py` on the first v0.19.0
  publish attempt; both now select only `wxwright*.AppImage` (and
  `wxwright*.deb`).
- **Sync no longer sends a full HTML preview document to the draft box.**
  Sending `<head>`/`<meta>` and the 677px preview wrapper as draft content was
  both invalid for WeChat and the reason a validate-after-sync gate rejected
  every Markdown sync; the service now sends the body fragment only.
- **Ambient MP credentials can be disabled explicitly.** `WXWRIGHT_MP_DISABLE=1`
  makes `wxwright_mp::load_credentials` return `None`, so converting Markdown on
  behalf of another service cannot silently upload local images to the user's
  permanent material library.
- **Settings no longer erase each other.** `settings.json` had three writers
  (AI providers, ComfyUI config, image model) and the AI writer serialized
  only its own two fields, so saving a provider silently wiped the ComfyUI
  config and vice versa; a corrupt file fell back to empty defaults and the
  next save emptied everything. All writers now go through one storage layer
  (`settings.rs`): merge unknown keys, atomic private write, and a corrupt
  file is refused with the original preserved instead of overwritten.
- **The assistant tool whitelist is enforced, not just declared.**
  `ASSISTANT_TOOLS` promised the model only read-only tools, but
  `call_tool_for_model` dispatched any name the provider returned, including
  draft delete/push and arbitrary-file upload. Names outside the whitelist
  are now refused at dispatch, with a regression test.
- **The webview trust boundary is closed.** CSP was `null`, the opener scope
  was `**`, and file commands read/wrote/launched arbitrary paths, so any
  frontend XSS equalled full local access. A strict CSP is set, the opener
  is scoped to `Documents/wxwright`, file commands enforce extension and
  size guards, and ComfyUI launch only runs the stored launcher path with an
  extension whitelist.
- **Untrusted Markdown can no longer exfiltrate local files or reach the
  intranet.** Local images must canonicalize inside the article directory or
  the managed library, parse as a real raster image, and stay under 32 MiB;
  remote image/avatar fetches reject loopback/private/link-local targets
  (including DNS answers and every redirect hop) and report oversize
  instead of silently truncating.
- **The icon master is finally in git.** `assets/` + `!assets/icon/` never
  worked - git cannot re-include files under an excluded parent directory -
  so `master.svg` and the brand-logo sources existed only on one machine.
  The ignore rules now exclude children and negate the two source
  directories; `release-bin/`, `*.pdb` and `muse-work/` are ignored too.
- **`LICENSE-APACHE` is the full Apache-2.0 text** (it was a 709-byte notice
  stub), matching the MIT OR Apache-2.0 declaration. The plaintext Agnes
  credential file was moved out of the repository root into
  `%APPDATA%/wxwright/`.

## [0.18.1] - 2026-11-03

### Fixed
- **The updater compiled only on Windows.** `install_inner` called the
  diverging `AppHandle::restart()` under a non-Windows `cfg` and then fell
  through to `Ok(())`, so on macOS and Linux the trailing expression was
  unreachable code - which `-D warnings` rejects. `main` was red on both
  platforms for six consecutive CI runs (since 2026-10-30) while every local
  gate stayed green, because this machine only builds Windows. The relaunch is
  now the tail of an `if cfg!(...)` branch, so no platform sees code after a
  diverging call. Behavior is unchanged on all three.
- **`copy --dry-run` no longer uploads.** The dry run built the real upload
  transport, so "check without touching my material library" wrote drafts of
  the article's images into the permanent library - and then reported the
  clipboard as clean. A dry run now runs with `ImageMode::Keep` and predicts the
  image gate through `ImageOutcome::dry_run_hostile()`, so it blocks exactly
  what the real copy would block (`uploads_skipped: true` when credentials are
  present, no network at all).
- **A failing `--out` no longer reports success.** `convert` printed its report
  before writing the artifact, so an unwritable destination produced
  `ok: true` followed by a second `{ok: false}` document - an agent reading the
  first one believed the file existed. The artifact is now written before
  anything is printed; an unwritable destination is a refusal (exit 2), with one
  error document and no partial file.
- **`convert` and `fix` report what actually happened.** Both hard-coded
  `ok: true`: a converted article with blocking violations exited 0, and in
  `--json` mode (the agent default) `fix` exited 0 even when blocking issues
  survived the repair. Blocking findings now set `ok: false` and exit 1, and
  `fix --out -` writes to stdout instead of creating a file literally named `-`.
- **Windows frontmatter was being ignored.** `strip_frontmatter()` only accepted
  `\n` line endings, so any `.md` saved with CRLF (Notepad, VS Code on Windows)
  had its `title` / `theme` / `platform` block silently rendered as body text.
  CRLF and a leading BOM are now accepted.
- **An AI undo snapshot no longer outlives a save.** `persistCurrent()` clears
  the one-click-repair and continuation snapshots, so "undo" cannot revert
  content that is already committed to disk (and re-dirty the article the user
  just saved).
- **JSON stdout is exactly one document.** Status, warnings, finding lists and
  the new `--verbose` diagnostics now go to stderr whenever stdout carries
  JSON, so a pipe never mixes an artifact with a log.
- **Every command that can fail says so.** `theme list`, `mcp install`,
  `image fit` and `bench` all carry `ok`; `image fit` treats a remote or inline
  image as an informational skip instead of failing an article whose images are
  all remote; `image upload` reports an unreadable path as that entry's error
  instead of discarding the uploads that already succeeded.
- **Login stores nothing on rejection.** Credentials are verified before they
  are written, a rejected AppID/Secret aborts without touching the keychain, and
  `--secret-stdin` keeps the secret out of shell history and the process list.
  Only `mask()`ed forms ever reach output.
- **`publish` is documented as what it is.** The command calls freepublish
  (发布 - makes the article public), not 群发 (mass send, which has no API). The
  agent card, the handbook, both README sets, the PRD command list and the GUI
  help text said otherwise; the refusal message now names freepublish.
- **`bench --iters 0` refuses** instead of indexing an empty sample set, and the
  result states which build ran (the P-2 budget is a release-build number).

### Added
- **`wxwright doctor --verify`** does a live token check and reports the account
  nickname; without it the credentials check is presence-only, and a 40164
  whitelist rejection is reported as a warning with the fix instead of being
  mistaken for bad credentials. A non-writable state directory is the one
  error-level check, so `doctor --strict` works as a CI/SCP preflight gate.
- **`crates/wxwright-cli/tests/cli_behavior.rs`** - 20 end-to-end tests that run
  the built binary in a sandboxed config root: exit contract, JSON purity,
  per-platform artifacts, frontmatter, dry-run guarantees, credential handling,
  refusals. They need no network and no real credentials.
- **`crates/wxwright-core/tests/doc_drift_test.rs`** pins the hand-written docs
  to the generated agent card: the full 20-command surface, all 12 MCP tools and
  their count, the output/exit-code contract, and the publish wording.

### Changed
- **`docs/agent-integration.md` rewritten** to the real surface: the command
  table gained `--platform`, `--input-format`, `image fit`, `draft delete`,
  `--secret-stdin`, `--no-verify`, `--no-keyring`, `doctor --verify` and
  `platforms`; `convert` and `doctor` can exit 1, `bench` can refuse, and the
  MCP tool list was three tools short.
- **The agent card states the output contract** (one JSON document, `ok` always
  present, artifact written before the report) and the per-platform artifacts,
  so an agent no longer has to guess what `convert --platform xhs` returns.

## [0.18.0] - 2026-11-02

### Added
- **AI one-click repair for validation errors.** The violations panel now has an
  `AI 一键修复` action. It audits with the same platform validator the rule chip
  uses, asks the active provider for strict JSON, preserves frontmatter and
  existing images, re-audits, feeds residual violations back for a second
  round, and keeps an undo snapshot. Headless callers get the same engine.
- **Every platform now has a machine-checked rule table.** X uses weighted
  length (CJK/emoji count 2) with a 280-character block; Instagram, LinkedIn
  and Facebook enforce their caption and image ceilings. The AI publishing
  brief is generated from the same descriptors, so prompt and validator cannot
  drift.
- **The assistant behaves as a publishing agent.** Every turn receives the
  active platform's machine-generated brief (limits, hashtags, format guidance)
  plus the live article title, format, selection and body. Continuations append
  at the end, strip a repeated ending/title, reject truncated fences, and refuse
  to append into an open fence; full rewrites (polish / adapt) can only replace
  the body, never be spliced mid-article. Long articles send both the opening
  and the ending for continuation instead of only the first 12k characters.
- **WeChat connectivity diagnostics.** Binding now validates the credentials
  against the live token endpoint before storing them; settings gains a
  `检测连通性` action that shows the account nickname or the exact blocker.
  A 40164 rejection names the machine's current IP, offers one-click copy and
  a shortcut to the MP console. The drafts tab and push path share the same
  classifier, and binding a WeChat account switches the editor to the WeChat
  channel so the draft box and push button are actually visible.

### Fixed
- **WeChat error bodies no longer masquerade as data.** Raw-JSON endpoints
  (draft list/get, freepublish) returned `{"errcode":40164,...}` as a successful
  payload; the drafts tab read `item` as an empty array and showed "no drafts"
  instead of the IP-whitelist error. Every token-authenticated call now fails
  loudly with the WeChat code and message.
- **Title caps are machine-checked.** WeChat (64 characters, block) and Zhihu
  (100, warning) title limits come from the platform descriptor, so the audit,
  the rule chip and the repair prompt agree and an over-limit title can no
  longer be reported as compliant.
- **Structural Markdown problems surface in the audit.** An unclosed code
  fence or an empty link/image target is now reported as `MD-1` / `MD-2`
  instead of silently corrupting the rendered article.
- **AI undo snapshots cannot cross articles or manual edits.** Opening another
  article, switching platform, typing in the editor/title, or applying another
  AI edit now invalidates the previous fix snapshot and continuation undo, so
  "undo" can no longer restore old content over newer work. A repair reply that
  arrives after the user has typed is discarded instead of overwriting the edit.
- **Direct-HTML articles stay in the WeChat channel.** Opening an HTML article
  whose stored metadata names another platform now normalizes it to WeChat
  instead of entering an HTML-plus-caption-platform state that had no valid
  preview or export.

## [0.17.0] - 2026-10-30

### Added
- **In-app online updates.** The version number at the bottom right is now the
  update entry: a background check against the latest GitHub release turns it
  into an accent button when a newer version exists, one click downloads the
  signed installer and reports progress in place. Windows runs the NSIS
  installer passively and relaunches; macOS and Linux swap the bundle and
  restart. Every artifact is verified against the embedded minisign public key
  before execution, and the update path honours the system proxy. Failures are
  classified (network / missing manifest / signature / install) so a release
  without a feed is not misreported as a proxy problem.
- **Signed release feed.** The release workflow now builds updater artifacts
  (`createUpdaterArtifacts`), signs them with the maintainer's minisign key,
  composes `latest.json` (`tools/make-latest-json.py`), attaches it to the
  release and verifies the asset plus the signing-key id. Without the signing
  secrets the pipeline still ships unsigned archives and the update feed stays
  dormant, so nothing breaks for contributors.
- **NSIS is the Windows release format.** The installer is per-user
  (`currentUser`), bilingual (Simplified Chinese / English), and doubles as the
  updater payload - no MSI is needed.
- A premium README trio: English and Chinese editions for GitHub, plus
  `README_GITEE.md` with Gitee-only badges, release links and clone/author
  URLs. `docs/gitee-sync-sop.md` now defines the two-document, two-push
  standards for keeping both repositories on the same commit tree.

### Changed
- **Every platform preview shell now honours the mock device's status bar.**
  Shells had reserved a fixed 34px while the iOS frame draws a 54px status
  overlay, so the clock and icons straddled the white header and the cover
  image. The inset is now derived from the selected device, and switching
  devices re-renders the active shell.
- **The Xiaohongshu shell matches the current note-detail layout.** Fixed
  white status + navigation bar (back, author, Follow pill, share), full-width
  cover with a `1/N` counter, carousel dots below the image, title/body/navy
  hashtags, a white comment list, and a fixed bottom bar with the comment pill
  and like/collect/comment counts. The author and Follow action live in the
  top bar, as in the real product.
- **The release workflow's version guard now runs on tag pushes too.** It was
  dispatch-only, so a tag-triggered run skipped the guard and GitHub skipped
  every job that needed it: the tag landed, the run showed `skipped` after one
  second, and no release was published. Tag names are now checked against
  `Cargo.toml` as well.
- `docs/release-automation.md` now covers updater signing, the feed format and
  the key rotation flow; `docs/auto-update.md` records the NSIS/updater design
  and the exact release checklist.

## [0.16.0] - 2026-10-21

### Added
- **The MCP surface reaches full CLI parity: 12 tools.** The three gaps an
  agent-only setup had against the CLI are closed:
  - `wxwright_draft_update` - replace an existing draft with a re-rendered
    article (same frontmatter handling, blocking/image gates and cover
    policy as the GUI's update path; the old thumb is preserved when the
    markdown still carries an uploaded image, otherwise a new cover can be
    passed - the API cannot read back the existing one);
  - `wxwright_fix` - the normalizer as a tool: compliance-fixed HTML plus
    fix records and remaining violations;
  - `wxwright_image_fit` - centre-crop the article's local images to a
    platform's primary shape (xhs 3:4 etc.) into an out_dir with a manifest;
    remote/data images are skipped, never fetched.
- The GUI assistant gains `wxwright_fix` in its read-only tool set (pure
  transform, no side effects).

### Changed
- The agent card (markdown + JSON) and the browser-demo card now list all
  12 tools; the drift tests lock the new surface.

## [0.15.0] - 2026-10-21

### Added
- **The drafts box "Edit" button pulls a draft into the article library.**
  Every pushed/updated draft is now linked to its local article through a
  `draft_media_id` frontmatter tag; Edit reopens that exact article, and a
  draft without a local copy fetches its body from the cloud (`draft_get` -
  the list endpoint runs with `no_content=1`) and imports as an HTML-format
  article that gets linked - so Edit never duplicates, and the next Edit
  always lands on the same document. The pencil icon means "pull into the
  editor"; the send icon means "overwrite the cloud draft from the editor"
  (HTML-format articles are refused with an explanation - they would push
  as plain text).
- **Drafts list caching.** Switching to the drafts tab renders instantly
  from a 2-minute cache instead of re-hitting the WeChat API on every tab
  switch; a Refresh button (next to the MP-console shortcut) forces a
  re-fetch, and pushes / deletes / account switches invalidate the cache.

### Changed
- The drafts hint line is now visible in the list and documents the new
  buttons; an unbound account shows a "bind the MP account" action instead
  of a raw error string.

## [0.14.1] - 2026-10-20

Fixes from an external MCP protocol test report (v0.10.0 re-verified against
0.14.0; the "missing tools" item was already stale - 9 tools shipped and the
agent card matches since 0.12).

### Fixed
- **A file path passed into a content argument is rejected, not rendered.**
  `wxwright_convert` / `wxwright_copy` / `wxwright_validate` /
  `wxwright_draft_create` / `wxwright_export` now detect a single-line
  path-shaped string in their text arguments and answer with an explicit
  contract error ("read the file first, pass its content") instead of
  silently rendering the path as the article body and calling it compliant.
- **Credential errors teach both the fix and the alternative.** Every
  "no credentials" answer (CLI and MCP) now says how to log in AND that
  https images with `image_mode=keep` are the no-login path - local/base64
  images do not survive a paste into the MP editor.
- **`wxwright login` on headless sessions names the fix.** The raw DPAPI
  error (ERROR_NO_SUCH_LOGON_SESSION) now comes with "run login inside an
  interactive desktop session, or retry with --no-keyring to store the
  secret in the local config file".
- **Contract documented at the boundary.** Every MCP `markdown` schema
  description and the agent card now state that arguments take text content,
  never file paths; the browser-demo card copy was regenerated from the
  drift-protected source.

## [0.14.0] - 2026-10-19

### Added
- **The WeChat phone mock renders the real article page, not just the body.**
  The preview now mirrors what a reader sees on weixin: title header, the
  account row (avatar + nickname from the active bound account, author slot,
  Follow button), publish time with IP-location line, the article body, and
  the fixed bottom bar - account logo + name on the left, 赞 / 推荐 / 分享 /
  写留言 on the right. Users can judge the final look in the app instead of
  test-publishing.
- **Title dedup in the preview.** The shell carries the title as the page
  header; a first `# H1` identical to it is dropped from the preview source
  (stats and saved markdown keep every character) so the title never shows
  twice.
- **Xiaohongshu note page fidelity.** The mock gains the comment block
  (count + sample comments + view-all row), the edited-date/IP line, and
  the complete bottom action row (like / collect / comment counts + share).
- **Instagram carousel dots** for multi-image posts.

### Changed
- The demo (browser) mode renders through the same 1:1 WeChat article shell
  instead of a flat static page.
- Platform preview screenshots (`docs/screenshots/platform-xhs.png`,
  `hero.png`) retaken against the new shells.

### Fixed
- **Stale preview conversions can no longer paint.** Rapid platform switches
  fired overlapping conversions and a slower older one could overwrite the
  newer selection's preview; each conversion now carries a sequence number
  and a superseded result is discarded.

## [0.13.0] - 2026-10-19

### Added
- **The article title is a first-class field.** The editor gains a title
  input above the body with a live counter against the MP 64-char limit
  (red past the limit). The field is the single title source for channel
  preview shells, platform exports, copy flows and the drafts-box push;
  the first `# H1` in the Markdown stays as a fallback for untitled docs.
- **Performance budget documented and enforced.** `docs/performance.md`
  gains the 500 ms interaction budget table (local compute / perceived /
  startup / network feedback classes), and `wxwright bench` now reports
  per-stage timings (`stages_ms_p50`: parse / render / stats / normalize /
  validate) so a regression can be attributed without a profiler.

### Changed
- **GUI startup renders the first preview before the background loads.**
  The editor content lands first and converts immediately; themes,
  library, models, ComfyUI status, WeChat status and the rest now load in
  parallel around it instead of gating the preview behind a serialized
  chain. The ComfyUI probe bounds an offline host to ~1 s (was 3 s) and
  never blocks the first render. The device frame is sized on the first
  paint (previously it rendered full-size and visibly shrank after init).
- **Engine full chain ~20 % faster** (interleaved A/B, 4 rounds). The
  validator built a violation node-hint string and cloned the style
  declarations for every element even on compliant documents; both are now
  lazy. The renderer memoizes per-role style composition per document.
- **Platform previews validate in parallel.** The channel preview and its
  rule verdict previously ran as two serialized IPC round trips per
  keystroke; they now race side by side (and the violations panel shows
  the platform verdict it advertises).
- **Notifications moved into the status bar.** The floating toast covered
  the dark-mode toggle under the device frame. Notices now render centered
  in the status bar with a colored dot (red persists for failures until
  the next notice), and clicking opens a timestamped history panel.
- **The editor stats row wraps on narrow windows.** Compliance badge,
  save state, account switcher and action buttons flow onto a second line
  instead of being squeezed; long account names ellipsize.
- **Input debounce 220 → 180 ms** - typing feels snappier while staying
  inside the 500 ms perceived budget.

### Fixed
- The status bar version string is filled from the app version at runtime
  (the hardcoded text had drifted two releases behind).

## [0.12.2] - 2026-10-18

### Fixed
- **The macOS app icon follows Apple's official template.** The icns shipped
  a full-bleed square, so the Dock/Finder icon ran visibly larger than every
  standard icon. icongen now composes the macOS variant automatically on the
  official grid - 824px continuous-curvature squircle (superellipse n=5) on
  the 1024 canvas, transparent margins, soft baked drop shadow - and writes
  icon.icns in the standard ten-entry PNG set. Windows/Linux stay full-bleed.

### Added
- **Icon SOP** (`docs/icon-sop.md`): per-platform geometry table, the
  icongen-only generation flow (hand edits and `tauri icon` regeneration are
  forbidden - both would ship an off-spec icns), pre-commit verification
  commands and a post-release dmg re-check.

## [0.12.1] - 2026-10-18

### Added
- **Accounts show nickname + avatar, not raw appids.** The switcher, the
  settings list and the status-bar chip display each account's WeChat
  nickname and logo (fetched from the account-info endpoint after binding,
  stored as display-only enrichment with an appid fallback when the fetch
  is blocked or offline).
- **One-click release dispatch.** A new "Release (dispatch)" workflow takes
  a version number in the Actions UI, verifies it matches Cargo.toml, cuts
  the tag, and the existing release pipeline builds every platform bundle.
- **Multiple WeChat accounts with quick switching.** Settings → WeChat MP API
  lists every bound account (label, masked appid, in-use badge) with per-row
  switch/remove; the bind form takes an optional label; the editor status bar
  shows the active account next to the push button with a one-click switch
  menu. Push / image upload / the drafts box all follow the active account
  (one `load_credentials` path, zero duplicated logic). Storage moves to a
  `[mp.accounts]` table with a per-account keyring slot; legacy single-account
  configs migrate on read without touching the stored secret. `wxwright
  login` / `logout` keep working (upsert+activate / unbind-all).

### Changed
- **WeChat developer-config guidance updated for the platform migration.**
  WeChat moved the API IP whitelist / AppSecret from the MP console (基本配置)
  to the WeChat Developer Platform (developers.weixin.qq.com, 我的业务 →
  公众号/服务号 → 基础信息 → 开发密钥). The help center, the inline 40164
  hint and the tutorial now point there.
- **The toolbar SVG kit entry is removed; the sidebar Components tab is the
  single surface.** The button only expanded the sidebar onto the tab - one
  library, one entry point.
- **Kit cards use a vertical layout.** The thumbnail spans the full card
  width on top; name, actions and description sit below it. The previous
  left/right layout squeezed long descriptions beside a fixed 72px thumb.

### Added
- **Empty-editor hint links to the kit.** With a blank editor the pane shows
  "start writing, or try inserting an interactive component" - one click opens
  the Components tab (discoverability after the entry consolidation).
- **AI-generated components are parameterized.** The SVG prompt now asks the
  model for a one-line params table after the snippet; each editable text /
  color / image slot becomes a real form field (color picker, upload, AI image
  fill) in the accordion editor, edits persist and flow into the inserted
  markup. Components without a table keep the fixed-snippet behavior.
- **Pin and recent-use ordering for custom components.** Custom cards can be
  pinned to the top; the rest sort by most recently used, then newest.
- **Insert undo.** The insert toast carries an Undo action that truncates the
  editor back to the pre-insert state.
- **ComfyUI settings gain browse actions.** The Checkpoint model field gets a
  "Fetch models" button that reads the live /object_info list from the running
  ComfyUI into a typeahead datalist; the launcher path gets a native file
  picker (bat/cmd/exe/ps1/py/sh).

## [0.12.0] - 2026-10-17

### Added
- **The SVG interactive kit becomes a persistent sidebar tab.** The article
  library gains a Components tab: thumbnail cards (real SVG mini-previews)
  grouped by category chips (guide / text / image / motion / mine), one-click
  quick insert per card, and an accordion editor with the live animated
  preview, parameter form and insert action. The kit popup is retired - the
  toolbar button now expands the sidebar onto the tab. Custom thumbnails are
  sanitized (script-capable nodes, inline handlers, ids stripped) before they
  touch the app DOM.
- **Two classic animated components: slide card and envelope reveal.** The
  slide card sends its cover sliding away on tap to uncover the content
  layer; the envelope flips its flap open and raises the long image out of
  the pocket - both sequenced SMIL (R-1.7 `begin="touchstart; click"`,
  fill=freeze), no scripts, no external assets.
- **AI image generation fills component image slots.** Every image parameter
  now has upload and AI-generate actions; the generated image comes back as
  a data URI and fills the slot. The AI component prompt additionally teaches
  multi-step sequencing (offset begins, translate/rotate groups).

## [0.11.2] - 2026-10-16

### Added
- **Intel Mac support: the release now ships an x86_64 dmg next to the
  Apple silicon one.** The macOS GUI matrix gains a `x86_64-apple-darwin`
  entry cross-compiled on the ARM runner (the same pattern the CLI matrix
  has used since the first release - macOS runners no longer have an Intel
  image). The cross-built bundle passes through the identical ad-hoc
  sealing and `codesign --verify` + CodeResources gate as the aarch64 one,
  and the artifact collector picks bundles from both `target/release` and
  `target/<triple>/release`. Intel users had no installer at all before
  this.

## [0.11.1] - 2026-10-16

### Added
- **Theme variants: six content-aware families plus zebra tables.** Roles
  now declare variants keyed by content shape, resolved at render time:
  `quote.hero` (short pull-quotes), `paragraph.lead` (first paragraph),
  `table.dense` (5+ columns tighten), `list.tight` (6+ short items compact),
  `code.wide` (long lines indent), `figure.portrait` (tall standalone images
  narrow and centre), plus `table_zebra` (meta switch + `table_zebra_bg`
  token). `roles.rs` stays the single source of truth; the AI theme prompt
  teaches the variants and the save path backfills defaults.
- **Direct-HTML entry, end to end.** An article with `format: html` in its
  frontmatter bypasses the Markdown template renderer: the body is
  normalized and validated as-is (`pipeline_html`), the GUI previews and
  pushes it through the same compliance chain (I-03 image gate included),
  the CLI takes `convert --input-format html`, and the AI assistant switches
  its system prompt to teach the compliant inline-style dialect when the
  open article is HTML. Markdown stays the default; both sources coexist.
- **One-click sync posting.** The publish-bindings pane gains a 同步发文
  action: post the saved article to every bound account (X, LinkedIn) in
  one click, per-platform failures isolated, unbound platforms skipped with
  guidance.
- **Sidebar drafts box.** The sidebar splits into 文章 / 草稿箱 tabs: cloud
  drafts load on demand, a pencil button loads a draft back into the editor
  for update, one-click delete, and an MP-console shortcut under every
  drafts state.
- **Live posting for X and LinkedIn.** The publish bindings pane used to end
  at token storage; the last mile - actually putting a post on the feed - is
  now wired end to end. The status-row push button doubles by platform: on
  WeChat it pushes a draft, on X / LinkedIn it publishes the article's
  caption export (the same linearisation `convert --platform` produces) with
  the article's local images fitted to the platform's image profile. X takes
  up to four images via the v2 media upload (the login scope gains
  `media.write`; nobody had bound an account before the scope change, so no
  re-login is forced), LinkedIn takes one via registerUpload + pre-signed
  PUT. API errors surface their response bodies, not bare status codes.
- **`wxwright draft delete --media-id <id>`.** A mistaken push could only be
  cleaned up by hand in the web console; the lifecycle now closes in the CLI
  the same way it opens.

### Changed
- **The theme prompt now demands the variant keys, and the save path
  backfills them from the theme's own palette.** Live generations wrote 30
  block roles and zero variants - the pull quote and the lede, the two
  places a theme's character shows, rendered flat. The prompt section is a
  required four-key block with a complete copy-paste example, and
  save_theme_artifact derives defaults from the theme's accent /
  text_secondary when a model still omits them. Verified across three live
  generations: the first (pre-fix binary) needed the backfill, the two
  after the prompt change wrote the variants themselves - dunhuang-fresco
  and nordic-minimal-snow both carry model-authored hero/lead blocks with
  their own palette colours.
- **X / LinkedIn posting guidance when unbound.** Hitting Post without a
  binding says exactly that and where to fix it, instead of a generic
  failure.
- **Every heavy Tauri command now runs off the main thread.** A review pass
  found eight sync commands doing blocking work on the UI thread (the 3s
  network probe in `comfy_status`, PDF/DOCX parsing, whole-image decodes per
  asset-grid cell, the 4-second library poll re-reading every article, file
  save/read). All are `async` + `spawn_blocking` now - a dead ComfyUI host
  no longer freezes the window for 3 seconds.

### Fixed
- **macOS dmg opened as "damaged" on Apple Silicon (v0.11.0 and earlier).**
  The release workflow never codesigned the bundle: with no
  `APPLE_SIGNING_IDENTITY` the tauri bundler skips codesigning entirely, so
  the shipped .app carried only the linker's automatic ad-hoc blob on the
  bare executable and no bundle seal (`_CodeSignature/CodeResources` did not
  exist inside the dmg - verified by disassembling the published v0.11.0
  aarch64 image and checking the embedded CodeDirectory, whose 3189 page
  hashes validate, proving the binary itself was intact). Gatekeeper on
  Apple Silicon reports a quarantined unsealed bundle as "damaged and can't
  be opened" with no bypass offered - the previous "right-click -> Open"
  advice never worked for that dialog. The release job now sets
  `APPLE_SIGNING_IDENTITY` (default `-` = ad-hoc) so the bundler seals the
  app inside-out at package time, adds a `codesign --verify --deep --strict`
  plus CodeResources-presence gate to CI, wires dormant `APPLE_*` secret
  mappings for full Developer ID notarization (empty secrets are unset
  before the build so tauri-bundler cannot mistake them for configured), and
  the READMEs replace the broken advice with `xattr -cr` / "Open Anyway"
  instructions. Full clean double-click launch still requires a Developer ID
  certificate + notarization (see docs/code-signing.md).
- **Five-expert review batch (engine / security / Tauri backend / frontend /
  release chain).** Highlights: AI illustration used to overwrite edits made
  while images generated - it now re-reads the file and bails out instead,
  and article writes are atomic (temp + rename). `strip_frontmatter` no
  longer swallows the body of an article that opens with a `---` horizontal
  rule. `<section/onmouseover>` can no longer slip past the markup
  allowlist, `validate_html` reports event-handler attributes as block
  violations, and the SVG-kit preview plus poster-rasterization iframes are
  sandboxed - the path from AI output to Tauri IPC is closed. CLI
  `draft update` regained the two draft gates (blocking violations +
  paste-hostile images) it never had, and CLI violation lines fall back to
  the violation message for platform rules outside the core table. The
  direct-HTML image gate is one quote-aware implementation
  (`paste_hostile_html_imgs`) instead of hand-rolled scanners that missed
  single-quoted `src='data:...'`. X access tokens auto-refresh from the
  stored refresh_token; LinkedIn expiry surfaces as a re-login instruction
  instead of a bare 401. Article images resolve only inside the article
  directory - an absolute src can no longer upload an arbitrary local file
  to X / LinkedIn. MCP `install` aborts on an unparseable client config
  instead of resetting it (JSONC configs kept their other servers), and
  MCP `convert` runs the full pipeline with violations included. Theme ids
  are filename-safe before `save_user_theme`; malformed chart JSON inside
  ``` fences stays code. Toast messages are escaped, the violations panel
  escapes rule ids, and the three remaining format-state gaps
  (rename/duplicate/import/drag-in) now carry the article's own format.
  X media uploads sniff the real image type instead of declaring every
  non-PNG a JPEG, LinkedIn enforces its 5MB limit, and DOCX extraction
  guards against oversized archives.
- **Bare chart JSON now renders as a chart - three live shapes, all covered.**
  The AI-quality audit drove the real assistant panel across task classes and
  found the model never wraps a chart spec in the ```chart fence (it teaches
  the fence; the model writes it bare). Three shapes shipped to readers as
  raw JSON: a spec-only paragraph, an intro sentence glued to the spec, and
  the spec line dropped straight under a table (CommonMark lazy continuation
  put the JSON inside a table cell). The engine now honours the contract the
  JSON itself carries: chart-looking lines are isolated into their own
  paragraph before parsing, and a paragraph containing a complete chart
  object renders the chart with any lead prose kept. The regression transcript
  that leaked went from 0 charts to 2 charts with zero leakage; the chat
  system prompt also carries the fence iron rule. Final live regression:
  3/3 deliver a clean chart.
- **Chart JSON inside fenced code stays code.** `isolate_chart_lines` now
  tracks ``` fences, so an example spec inside a ```json block keeps its
  original form instead of being rewritten into a live chart.

### Security
- **Hardened the WebView boundary flagged by the security review.** The two
  AI-content iframes (SVG component preview, poster rasterization) are now
  sandboxed, event-handler attributes are a block-level HYGIENE violation at
  the validator, the direct-HTML export path runs the same normalize chain
  as every other write exit, `export_html` cannot land un-normalized markup
  on disk, and the release workflow grants `contents: write` to the publish
  job only. CI declares read-only permissions.

## [0.11.0] - 2026-09-29

> The entries below this heading come from a multi-agent review round
> (four independent reviewers: correctness, engineering governance,
> architecture, plus a dedicated verifier whose job was to falsify the other
> three). Three blocking defects were confirmed by hand and by black-box
> reproduction; every fix ships with a test that fails without it.

### Fixed
- **The SVG embed admission was a blocklist - and it let event handlers
  through.** `svg_embed_allowed` rejected a hand-written list of ten patterns
  (`onerror`, `onload`, `onclick=`...); `<section onmouseover="x()">` passed
  because nobody had thought of that handler yet, and rendered verbatim into
  the article with a live event attribute (the normalizer's hygiene pass
  stripped common ones downstream, but the parser-level admission was the
  wrong trust boundary - exactly the "a blocklist is only as good as its
  author's imagination" failure iron law 13 warns about). Admission is now
  the same quote-aware allowlist scanner the html channel uses, over an
  explicit SVG vocabulary (drawing elements, paint servers, SMIL animation)
  plus the dialect wrappers; anything outside it degrades to escaped text.
- **The chat "stop" button never worked.** `chat()` took the *previous* value
  of `GEN_SEQ.fetch_add(1)` as its generation while `stop()` stored the
  post-increment value, so the streaming loop's `STOP_GEN == my_gen` test was
  unsatisfiable - clicking stop never broke a stream. Worse, the stale
  `STOP_GEN` left behind then matched the *next* chat's generation and killed
  it on its first chunk. A commit titled "real chat stop" had claimed this
  earlier but only changed the disconnect path, not the comparison. The
  generation arithmetic now lives in `next_generation()` /
  `mark_stop_for_current()` (free functions over `&AtomicU64`) so it is
  unit-testable; two tests cover both directions and both fail if the `+ 1`
  is removed.
- **Malformed hex colors panicked the validator.** `css_color_rgb` sliced
  `#RRGGBB` by byte index, so a value of exactly six bytes containing a
  multi-byte character (`#中ab` = 1 + 3 + 1 + 1) split inside that character:
  `wxwright validate` died with exit code 101. A hex color is ASCII by
  definition, so a non-ASCII value is now rejected up front.
- **The 500-entry violation cap could hide a blocking finding.** `add()`
  dropped everything past `MAX_VIOLATIONS` regardless of severity, so 500
  warnings followed by a `<script>` produced `compliant: true` and exit 0 -
  a non-compliant article reported as shippable. Warns are still capped at
  500; blocking findings now have their own ceiling (4000) and can never be
  truncated away. Affected `wxwright validate`, the MCP `wxwright_validate`
  tool and the GUI badge alike.
- **Two more image gates were missing.** The MCP `wxwright_copy` handler
  hand-rolled `inlined && !mmbiz` instead of the shared predicate (so
  plain-http URLs and failed loads slipped through while the CLI blocked
  them), and `wxwright_draft_create` had **no gate at all** - an agent could
  push a draft with base64 images and blocking violations. Both now use
  `ImageOutcome::paste_hostile()`, and the new `tests/image_gate_test.rs`
  scans the sources so a hand-rolled filter cannot reappear.
- **`[block.h6]` was rejected by the theme validator.** `render_heading`
  builds `format!("h{}", level)` for every level the parser can emit (1..=6),
  but `roles.rs` only declared h1-h5, so `validate_generated_theme` refused a
  key the renderer honoured. h6 is declared now, and the contract test grew
  the reverse direction it was missing: it drives every heading level
  end-to-end and asserts both that the override lands *and* that the key is
  declared. `toc_title` was renamed `toc_heading` because it looked
  indistinguishable from a `toc` + `_title` suffix expansion.
- **A stop that landed before the first chunk looked like a transport
  error.** `chat()` treats "stream ended with no `data:` line" as "the
  provider ignored `stream: true`, try to parse a whole JSON body". A stop
  click that arrived before the first token therefore fell into that branch,
  failed to parse an empty body and surfaced `响应不是 SSE 流也不是 JSON: ` -
  a user who stopped a slow generation saw a confusing protocol error instead
  of a clean stop. The fallback now runs only when the run was not stopped.
  Found by driving the real provider end to end: the stop worked (the loop
  broke on its first iteration) but the reporting did not.
- **Every foreign HTTP call was dead on a machine behind a proxy.** `ureq`
  reads neither the environment nor the Windows system proxy (its
  `proxy-from-env` feature is opt-in, has no `NO_PROXY` support, and prefers
  `ALL_PROXY` over the scheme-specific `HTTPS_PROXY`), so with Clash/Mihomo on
  127.0.0.1:7897 the AI assistant, cloud image generation and the X/LinkedIn
  token exchange all failed with `os error 10060` while `curl` worked fine.
  The foreign endpoints now build their agents through `net::with_env_proxy`
  (`util::proxy_url_from_env` honours `HTTPS_PROXY`/`ALL_PROXY`/`HTTP_PROXY`
  in that order, plus a `NO_PROXY=*` opt-out). ComfyUI and the WeChat MP API
  stay direct on purpose: loopback through a proxy is pointless, and routing a
  domestic API through a foreign tunnel would make a working path worse.
- **`redact_secrets` missed two shapes.** The parameter-boundary set had no
  `;` separator and key matching was case-sensitive, so `?a=1;secret=LEAK`
  and `?SECRET=LEAK` passed through untouched. Both are covered now, with a
  guard test that unrelated names (`errcode`, `mysecret`, `secret_sauce`)
  are still left alone.

### Added
- **Automated guards for the two iron laws that had none.** The review found
  that iron law 2 (a `#[tauri::command]` must be registered in `lib.rs`) and
  iron law 4 (every UI string needs both a zh-CN and an en entry) were enforced
  only by discipline. Both are now locked by `tests/gui_governance_test.rs`:
  - it diffs the functions carrying `#[tauri::command]` against the
    `generate_handler!` list, in both directions, so an unregistered command
    (pitfall 4: `extract_document_text` shipped dead) or a stale registration
    fails the build;
  - it compares the key sets of the two `I18N` dictionaries and checks that
    every `data-i18n*` attribute in `index.html` resolves in both. The parser
    strips JS string and template literals before scanning for `ident:`, so a
    URL or a `${...}` interpolation inside a value is never mistaken for a key.
  Both guards were proven by breaking the code on purpose (removing a
  registration and deleting an `en` key) and confirming they go red.
- **CI: JS syntax gate and `--locked`.** The UI is ~4k lines of hand-written
  vanilla JS with no bundler, so `node --check` now runs over every
  `gui/ui/*.js` on all three platforms. Cargo invocations in CI pass
  `--locked` so a stale `Cargo.lock` fails loudly instead of silently
  resolving new versions.
- **Theme system v2: role × variant styles (content-aware layouts).** A theme
  could previously give each role exactly one look, so a one-line pull quote
  wore the same box as a three-paragraph citation and the article's opening
  paragraph looked like every other one - the ceiling the architecture review
  named as the single blocker between "AI generates a theme" and "AI
  generates any style". Roles now declare content variants
  (`roles::RoleDef.variants`), keys live in the same block table as dotted
  names (`[block.quote.hero]`, `[block.quote.hero_leaf]`), and the merge
  order at the one override point (`apply_role_overrides`) is defaults <
  base role < variant. The renderer classifies content at render time:
  `quote.hero` fires on a single paragraph of at most 40 visible characters,
  `paragraph.lead` on the document's first paragraph. The variant list is
  generated into the AI theme prompt (`prompt_variant_list()`) and
  `validate_generated_theme` accepts exactly the declared set - the same
  bidirectional contract the roles table already had, with tests proving a
  hero declaration reaches the short quote and never the long one, and that
  variant properties win over base ones while inheriting the rest.
- **Image fit: cross-platform crop matching (`wxwright image fit`).** The
  engine could resolve images (dimensions, inline, upload) but processed zero
  pixels, so a 16:9 landscape landed on Xiaohongshu's 3:4 cover as a broken
  frame. `img::fit_to_profile` centre-crops (cover semantics) to a platform's
  primary shape and clamps the width, never upscaling; PNG stays PNG so
  transparency survives, everything else encodes JPEG q85, and an image that
  already fits returns byte-for-byte untouched. The shape comes from
  `PlatformSpec::image_profile()` - rich-text platforms get a width clamp
  only, image-note platforms take their first preset (the same data the size
  studio shows). GIF refuses to fit rather than silently dropping animation.
  The CLI exposes it as `wxwright image fit <md> --platform <id> --out-dir D`
  with a JSON manifest; remote/inline images are reported as skipped instead
  of fetched (core never does network IO).
- **`illustrate`: one job from article to illustrated article.** Text
  generation and image generation were separate job kinds with nothing
  joining them, so "one-click creation" stopped at the article. The new
  jobs.rs kind asks the text model for illustration slots (anchor = verbatim
  paragraph prefix, alt, prompt), keeps only slots whose anchor really
  exists in the file, generates one image per slot via the cloud image
  model, fits each to the article platform's profile, writes
  `<article>-illust-N.jpg` next to the article and inserts the markdown
  reference after the anchor paragraph. Cancellation propagates between
  images; a paragraph that wraps across lines falls back to end-of-document
  insertion rather than failing a job that already paid for the image. The
  frontend is one toolbar button running the standard button-state machine -
  progress lines in the status bar, the article reloads with its images when
  the job lands.
- **```html fences: the AI's rich-block channel.** The request behind "let the AI
  produce richer layouts than Markdown + a theme can express". A ```html fence
  whose markup passes an allowlist is emitted verbatim and then normalized by
  the pipeline like every other block, so the compliance fixes still apply and
  the official-spec validation still runs on the result. A fence the allowlist
  rejects degrades to a plain code block instead of reaching the renderer, and
  Markdown-native HTML keeps its old behaviour (escaped) - the two paths are
  distinct IR variants precisely so that loosening one cannot loosen the other.
  The allowlist is the dialect's own vocabulary plus a ban on event handlers and
  executable URL schemes; `img` and `a` are excluded on purpose (images must go
  through the material gate, links do not survive the MP editor).
  The chat assistant teaches this channel in its system prompt, with the tag
  list generated from the same `HTML_BLOCK_TAGS` table the gate enforces
  (`prompt_html_tags()`, the same single-source pattern as the theme role
  prompt) - the prompt and the gate cannot drift apart.
- **Tool calling for the AI assistant** (DeepSeek-harness style loop). The chat
  command hands the model a read-only slice of the MCP surface (validate /
  convert / export / themes_list / draft_list), executes the tool calls it asks
  for across up to six rounds, and streams the answer as before. The tool
  schemas are built from `tools_list()` so the assistant's view of a tool
  cannot drift from the MCP surface, and a test locks `ASSISTANT_TOOLS` to
  read-only tools - an assistant that can push to the user's drafts box on its
  own is not an assistant. Providers that reject a `tools` argument degrade to
  a plain chat instead of failing the turn. The frontend surfaces each round
  as one line of status inside the streaming bubble (no new panel), in both
  languages.

### Changed
- **Plain-text exports keep the content's meaning.** The caption renderer
  linearised a callout card into bare text and kept raw `[x]` / `[ ]` task
  markers, so an article written with the syntax the AI is taught delivered
  "重点标题 重点卡正文。" and "[x]" on platforms that never see the card
  styling. Callouts now become a labelled line (【笔记】/【划重点】/… from the
  same i18n table the dialect chips use) and task items render checkmark
  glyphs. The GUI demo fallbacks (plain-HTML zhihu body, caption text) were
  aligned with the engine for the same reason - the demo showed literal
  `*斜体*`, `~~删除线~~` and `[!NOTE]` where the engine delivers styled text.
  The static demo preview also predated the card-container fix, so its three
  cards showed a label chip with the body sitting outside the tinted card;
  regenerated from the current engine.
- **Bare HTML now joins the same allowlist channel.** Live testing with the
  chat assistant showed the model keeps writing bare HTML no matter what the
  prompt teaches (three rounds with an iron rule and an example in the system
  prompt), and block-level raw HTML used to escape into visible source text -
  the "AI-generated HTML is directly usable" promise broke on model
  behaviour, not on the engine. Admission is now one predicate everywhere:
  markup that passes the tag allowlist renders verbatim (block level, inline
  mid-sentence, and fences alike) and then runs the same normalize + validate
  pipeline; markup that fails escapes, exactly as before. This also flushed
  out a real pre-existing hole (below).
- **The platform descriptor is data for behaviour too, not just for capability
  flags.** `validate_platform_caption` opened with
  `if platform != "xhs" { return vec![] }`, so the registry needed a `match`
  somewhere else the moment a second platform gained caption limits. The rules
  are now a `caption_rules` table on `PlatformSpec` with a small declarative
  `CaptionCheck` vocabulary; the validator reads the descriptor and does not
  know which platform it is looking at. A new test asserts that the number of
  violations equals the number of declared rules per platform, so the id branch
  cannot come back.
- **`convert --platform` reports the platform's caption rules and exits 1 on a
  blocking one.** The CLI silently handed back a caption that broke the
  platform's limits while the MCP `wxwright_export` tool reported the same
  violations - same engine, two answers. Both now surface them, and the exit
  code follows the contract `validate` already used.
- **Documentation caught up with the code** (the review's biggest single
  finding: 10 of 12 spot-checked claims did not match reality).
  `AGENTS.md` corrected the app.js line count (~2900 -> ~4100), a
  non-existent `crates/wxwright-gui/` path, the MCP tool count (7 -> 8), the
  platform count (6 -> 7, Instagram was missing) and the test counts;
  iron law 12 now says five write paths, not three. `CHANGELOG.md` corrected
  the role/key arithmetic (26 roles, 54 keys - verified by a new test rather
  than by hand).

- **The article sidebar never noticed externally created articles.** `refreshLibrary`
  ran only after in-app actions, so an article written by the MCP server or the
  CLI showed up in the GUI's library list only after a restart (and re-opening
  the window). The sidebar now polls `list_articles` every 4 seconds and
  re-renders only when the id/updated signature changes, plus an immediate
  check on window focus. The refresh touches the list only - the open editor
  keeps its content, so an external rewrite can never clobber unsaved edits.
- **Callout card bodies rendered outside the card.** `render_card` closed the
  card container right after the title strip and appended the body blocks as
  sibling sections, so on every theme the `[!WARNING]` / `[!IMPORTANT]` /
  `[!TIP]` / `[!NOTE]` backgrounds covered only the label line while the body
  sat on the plain page background - cards looked like thin colored strips.
  Body blocks now render inside the container section, on the card background.
- **AppSecret could reach logs, JSON output and toasts.** `wxwright-mp` builds
  its request URLs with the AppSecret / access_token in the query string, and
  `ureq`'s status-error `Display` renders as `"{full_url}: status code {code}"`.
  Any 4xx/5xx (proxy, WAF, CDN) therefore printed the credential in clear text.
  All engine error paths now run through `util::redact_secrets`, a hand-written
  scanner (no regex) that masks the value of `secret`, `appsecret`,
  `access_token`, `client_secret`, `refresh_token`, `session_key`, `code`,
  `code_verifier` and `ticket` - only at parameter boundaries, so `errcode=`
  is never mistaken for `code=`. Four unit tests cover the ureq-shaped string,
  the OAuth case, the `errcode` trap and multibyte input.
- **AI-authored card styling was silently discarded.** The theme prompt
  advertised `card_note` / `card_tip` / `card_keypoint` and friends, but
  `render_card` computed the role and then threw it away (`let _ = role;`), and
  `base_leaf` hardcoded `paragraph_leaf`. A theme that only styled cards
  produced byte-identical output and nothing failed. `render_card`,
  `base_leaf`, `render_paragraph`, `render_quote`, `render_code`,
  `render_table`, `render_list_item`, `render_standalone_image`, `render_toc`,
  `render_rule` and `render_formula` now all consult `theme.blocks` through
  `css()` / `css_owned()`. The `paragraph` role was ignored the same way and is
  fixed too.
- **The role contract can no longer drift.** New `wxwright_core::roles`
  module holds the canonical table (26 roles, 54 expanded keys); the renderer,
  the AI theme prompt (`theme_schema()` builds the advertised list from it) and
  `validate_generated_theme` (which now rejects any `[block.*]` key the
  renderer would never read, instead of accepting a theme that silently
  no-ops) all read the same source. `tests/theme_roles_test.rs` gives every key
  a distinctive declaration and asserts it reaches the rendered HTML.
- **The GUI draft push had no I-03 gate.** `wx_push_draft` checked blocking
  violations only, so a failed image upload silently degraded to a base64 data
  URI and the draft shipped with images the MP editor renders as broken. It now
  shares `ImageOutcome::paste_hostile()` with the CLI copy path. The predicate
  also covers plain-`http` hosts and images that failed to load, both of which
  previously slipped past the CLI filter too.
- **`wxwright doctor` always exited 0**, so it could not gate a CI or SCP run.
  It now returns 1 when any check fails, gains `--strict` (warnings fail too),
  and reports two new checks: a writable state directory (`err` when read-only)
  and whether the desktop app has an AI provider configured (`warn`).
- **A fast AI job could hang the trigger button forever.** The backend inserts
  the job, spawns it and only then returns the id, so a job that failed
  immediately emitted `done`/`error` before `ai-jobs.js` had registered a
  handler; the event was dropped and the promise never settled.
  `ai-jobs.js` now buffers events that arrive before their handler exists and
  replays them on registration.
- **A panicking job leaked its registry entry.** `jobs.rs` removed the job as
  the last statement of the worker closure, so an unwind skipped it and
  `ai_job_stop` kept answering `true` for a job that was gone. A `JobGuard`
  with `Drop` now does the cleanup, the worker body is wrapped in
  `catch_unwind`, and a panic emits a terminal `error` event so the UI
  recovers.
- **Token expiry only retried on one of three call paths.**
  `upload_material_once` and `post_with_token` (draft add/update) never
  refreshed, so a long session died half way through. All authenticated calls
  now funnel through `with_token_retry`. Upload backoff is exponential
  (500ms/1s/2s/4s) instead of a flat `500ms * attempt`.
- **Cache-bust versions had drifted** (`app.js`, `pet.js`, `ai-jobs.js` were
  all edited after their `?v=` was set, so a WebView could serve the old
  script). Bumped to app v25 / pet v20 / ai-jobs v20.
- **Fallback credential files were world-readable on Unix.** `config.toml`
  (which holds the AppSecret in clear text under `--no-keyring`),
  `settings.json` and `social-bindings.json` are now written through
  `util::write_private`, which applies 0600. Windows keeps the per-user
  %APPDATA% ACL; the difference is documented in the function.
- **7 dead Tauri commands removed** (`ai_complete`, `ai_generate_svg`,
  `ai_generate_theme`, `ai_image`, `comfy_txt2img`, `comfy_img2img`,
  `validate_md`). The frontend never invoked any of them after the unified
  `ai_job_start` runtime landed, leaving two generation runtimes side by side
  with different budget ladders. `ai::complete` / `chat_once` /
  `generate_theme` are now `#[cfg(test)]`-only (the opt-in live smoke tests
  still drive them); `generate_svg_component` was genuinely dead and is gone.
- **`platform` id dispatch moved into the descriptor.** `export_kind(id)`
  matched on strings while the registry claimed "descriptors are data"; the
  kind is now a `PlatformSpec` field. `resolve_platform(id)` reports whether an
  id was recognised, so a typo in `frontmatter` or `--platform` warns instead
  of silently rendering WeChat dialect.
- **The state directory had three definitions** (`theme::user_themes_dir`,
  `mp::config_path`, `ai::settings_path`, plus three copies in `comfy.rs`).
  They all read `wxwright_core::util::config_root()` now, which is what
  `doctor` probes.
- **Caption exports emitted stray blank lines** - the collapser only reduced
  runs of four newlines to three. Captions now collapse to a single paragraph
  break.

### Added
- **Push-draft cover picker**: articles without an inline image now ask for
  a local cover image (file dialog) when pushing to the MP drafts box; the
  picked file uploads to the material library as the cover thumb. Backend
  accepts `coverImagePath`; on the NO_COVER failure the UI now asks for a
  cover file and retries once, and the error surfaces the per-image upload
  warnings (the classic cause: the MP IP whitelist, errcode 40164).
- **GUI draft-box push**: the editor status row gains a Push-draft button
  (WeChat platform only) that runs the same chain as `wxwright draft create`:
  dialect render with the article theme, local images uploaded to mmbiz,
  blocking-violation gate, then the MP drafts API. Closes the
  "promise-without-button" gap found in the release review.
- **`wxwright convert --platform <id>`** and the MCP **`wxwright_export`** tool:
  one Markdown source now reaches every registered platform from the CLI and
  from an agent, not just from the desktop app. WeChat returns dialect rich
  text, Xiaohongshu / Facebook / Instagram / X / LinkedIn return the plain-text
  caption they actually consume, Zhihu returns Markdown unchanged.
- **AI replies gained a "Copy rich text" action**: the reply can go straight
  into the 公众号 editor without first replacing the article body. The copy
  chain is shared with the topbar button (`copyRichMarkdown`), so the blocking
  and paste-hostile reporting is identical.
- **Draft metadata**: `wx_push_draft` now reads `author` and
  `digest`/`summary`/`description` from the article frontmatter (digest capped
  at the WeChat 120-character limit) instead of sending empty strings.

### Changed
- The agent card no longer hands agents `wxwright publish <draft_id> --yes`.
  群发 is irreversible and reaches real subscribers; the card now states
  explicitly that a human must trigger it from the desktop app.
- `wxwright-mp` no longer depends on `dirs` directly (the CLI dropped it too).

### Docs
- README / README.zh-CN / docs/agent-integration.md list the 8th MCP tool.

## [0.10.0] - 2026-09-26

### Added
- **AI theme generation hardening** (found by the live theme matrix test -
  three wildly different styles generated against the real provider):
  - `sanitize_model_toml` repairs the model-output failure classes before
    parsing: pseudo-class and nested-subtable headers (`[block.a:hover]`,
    `[block.task.completed]`) are dropped with their bodies, duplicate table
    headers are merged, duplicate keys inside a section collapse (last
    wins), and stray prose before the first table is removed.
  - generate_theme gets its own budget ladder (start 8192, cap 32768) -
    reasoning models burned the shared 16384 cap on thinking alone and
    never emitted a byte of TOML; the retry prompt now asks the model to
    skip the thinking expansion, and failures persist the last attempt to
    `themes/last-failed-theme.txt` (the path rides in the error message)
    so line numbers match the dump exactly.
  - THEME_SYSTEM prompt: contrast is now measured against the theme's own
    background (dark themes were effectively forbidden by the old "vs
    white" wording) and font-family demands are answered with safe
    approximations; THEME_SCHEMA enumerates the exact `[block.*]` role
    whitelist.
  - `live_theme_matrix_smoke` (opt-in) generates the three-style matrix on
    every run.
- **Default article is now a full user manual**: the built-in sample
  (first-run / load-sample) and a fresh library entry carry a complete
  bilingual-audience user manual covering writing and preview, the article
  library, the 7-platform channel trio, themes, the AI assistant, the four
  studios, BYO publish bindings, Agent/CLI/MCP access, key security and the
  FAQ. Passes the strict validator with zero violations.
- **Live article-generation smoke** (`live_article_generation_smoke`,
  opt-in like the theme smoke): drives the AI assistant's generation engine
  (sync complete() path with the budget ladder) against the real provider
  and asserts a structured article comes back.
- **Setup guide + BYO publish bindings**: a question-mark button in the topbar
  opens a bilingual setup center covering every integration (AI providers,
  WeChat MP API, ComfyUI, the X / LinkedIn / Facebook / Instagram publish
  bindings and Agent MCP) with step-by-step guides and official-portal links.
  Settings gains a Publish bindings pane: per-platform bring-your-own client
  credentials stored in the OS keyring (local-file fallback, never in any
  repo). One-click login is implemented end to end for X (OAuth 2.0 PKCE
  public client, fixed loopback callback port 8761) and LinkedIn (3-legged
  code flow, port 8762): the system browser opens, a local loopback listener
  captures the redirect, tokens are exchanged and stored - no cloud service
  involved anywhere. Facebook/Instagram keep the credential interface while
  their login flows stay gated (Meta review wall, Instagram public-URL media
  requirement); the research behind this lives in
  docs/social-publish-oauth-feasibility.md. Six new unit tests cover the
  PKCE pair, auth-URL contracts, callback parsing, the loopback listener end
  to end (including stray-request skipping), storage round-trip and
  token-leak safety of status payloads (102 tests total).

### Fixed
- **Theme canvas in file exports**: the HTML export wrapper hardcoded a
  white page background, so AI-generated dark themes (which declare
  `background = "#121212"` with light text) exported unreadable pages -
  caught while rendering the new user manual with the dark-code AI theme.
  The wrapper now paints the theme's canvas colour; built-in themes, which
  declare no background key, keep the neutral white page. Three new tests
  lock the behaviour (105 total).
- **UI audit fixes** (2026-09-26, full ledger in docs/button-audit-findings.md):
  15 issues from a button-by-button audit of all 16 UI zones. Highlights:
  - `t()` now returns the key name on a missing i18n key (iron law 4 was
    documented but never implemented); `saved_new_ok` (new-article save toast
    rendered a literal "undefined") and `f_logo` (EN mode kept a Chinese
    label) were missing from both dictionaries and are now dual-language.
  - Duplicate ids removed: the AI-drawing dialog launch-path input was dead
    (every read/write hit the settings-pane twin) - renamed to
    `imggen-launch-path` with two-way sync; the SVG-kit detail span
    (`svgkit-desc-view`) is now populated on component selection.
  - `demo-agent-card.md` regenerated from `agentcard.rs` (it listed 4 of the
    7 MCP tools); a drift test now locks the demo card to the core source.
  - Escape closes the topmost visible modal (the prompt modal goes through
    cancel so a pending promise resolves cleanly).
  - Demo fidelity: status bar no longer sticks at "Converting...", character/
    word/image stats compute locally, library search filters, the theme
    dropdown mirrors the 3 built-in themes, asset-stub buttons answer with a
    demo toast instead of silently doing nothing, poster/fit preset labels
    translate their size vocabulary to English.
- **Code-review sweep over all prior requests** (2026-09-25) found and fixed:
  - `addAttachment` was defined twice in app.js; the later md/txt-only
    definition shadowed the multi-format version, so PDF/DOCX/HTML/images
    attachments never actually worked despite the backend being complete.
    Deduped to the multi-format implementation (extract_document_text +
    vision image parts).
  - Drag-dropping documents (txt/pdf/docx/html/csv/json/xml) onto the window
    now routes them into AI attachments (previously only images and .md were
    handled); attachment button tooltip updated accordingly.
  - The wxwright-logo triple-click easter egg (Mozai party) had been lost in
    an earlier init rewrite; restored.
  - AI chat "stop" now really disconnects: the SSE read loop checks the stop
    flag between lines and drops the connection instead of only halting
    rendering after the full download.

### Added
- **Pixel-level per-platform preview shells**: the single shared "note" shell
  (accent-colour-only difference) became one faithful layout per platform,
  researched against each platform's real feed anatomy - Xiaohongshu note
  detail (full-bleed 3:4 cover, on-image action rail, fixed author/comment
  bottom bar), X post (40px avatar rail, handle header, 16:9 rounded media,
  reply/repost/like/views metric row, blue hashtags), Facebook card (#F0F2F5
  page, 8px white card, reaction cluster, three-column like/comment/share
  bar), Instagram post (script wordmark, gradient story-ring avatar, 4:5
  media, action row + likes + username-prefixed caption), LinkedIn card
  (#F4F2EE page, 48px avatar + headline + globe, reaction cluster,
  four-column like/comment/repost/send bar) and a Zhihu article page (blue
  follow pill, author row, justified 15px body, upvote action bar). Each
  shell renders its strings in the active UI language.
- **Instagram as its own platform**: "Meta (Facebook/Instagram)" split into
  Facebook (id `meta`, kept for stored articles) and Instagram (id
  `instagram`, image-note flow with 4:5 / 1:1 / 9:16 presets); both got
  official Simple Icons marks. Demo mode (http.server 8742) now carries the
  full platform set and renders channel shells too, so every platform shape
  is reviewable in a plain browser.
- **AGENTS.md**: a takeover guide for any AI agent (architecture map, commands,
  hard invariants, the full pitfalls ledger, verification protocol and a
  pre-delivery checklist). The pitfalls table records every historical
  incident (silent patch failures, duplicate definitions shadowing features,
  unregistered commands, stale dist, cache-bust misses, ...) so they are not
  repeated.
- **Platform switcher with official marks**: the native select became a
  custom dropdown showing each platform's official logo tile (WeChat green,
  XHS red, Zhihu, X, LinkedIn - Simple Icons CC0 plus the official LinkedIn
  icon SVG from Wikimedia Commons); the toolbar trigger carries the active
  platform's mark and colour (evaluated: tinted trigger beats a full
  colour-changing top bar on clash-risk and consistency).
- **Language toggle actually wired**: btn-lang had no click handler (the
  dictionary and applyI18n existed but were never reachable). It now flips
  zh-CN/en, persists, re-renders every dynamic surface and gained a
  data-i18n-title / data-desc-i18n mechanism; 73 hardcoded strings across
  toolbar tooltips, provider form, ComfyUI section, about, theme presets,
  poster/size/asset/svgkit panels and the QR modal got keys in both locales;
  a duplicate `comfy-start` id (dead second button) was fixed on the way.

### Fixed
- **Mozai form switching**: the cross-fade layering introduced earlier read
  as a harsh transition; removed entirely (two-layer system, CSS and markup
  included) back to a direct form swap.
- **XHS note shell now uses the official 3:4 card geometry** (1080x1440
  aspect-ratio for the image strip and the no-image title card) instead of
  fixed-height crops.
- **AI generation buttons are reused as stop buttons**: the job console /
  thinking box / separate stop button are gone; while a job runs its trigger
  button shows a spinner plus 停止 and clicking it cancels (capture-phase
  handler, backend real disconnect unchanged). Console mounts and CSS were
  removed from all four panels.
- **Channel preview: the platform's own layout in the phone mockup** (the
  missing half of platform switching). One article, one shape per channel:
  WeChat keeps the dialect article scroll; image-note platforms (Xiaohongshu
  first) render inside the same device as a feed-note shell - image strip
  (swiper dots, up to 9), note title, author row, caption text with
  highlighted hashtags and a like/save/comment action bar, accent-coloured
  per platform; Markdown-friendly hosts (Zhihu) get plain typographic HTML
  (`platform::render_plain_html`, real headings/lists/tables with resolved
  inline images). Backed by the `platform_preview` command returning a
  per-channel preview model (article / note / plain) built on the caption
  renderer and the image pipeline's resolved sources.
- **Platform export adapters & per-platform rule tables** (the essential
  platform difference, PRD §16): the primary copy action now produces the
  target platform's own artifact - WeChat keeps dialect rich text,
  Xiaohongshu copies a plain-text caption (markdown linearised via the IR:
  bullets, image placeholders, links keep text only since caption hosts do
  not autolink), Zhihu copies raw Markdown. The compliance chip follows the
  platform rule table: Xiaohongshu gains XHS-1..5 (title <=20 chars, note
  body <=1000 chars blocking, hashtag convention, image-set presence, <=9
  images); non-WeChat targets show the platform verdict instead of the
  dialect verdict. Platform is persisted per article in frontmatter
  (`platform:`), restored on open, and switching marks the article dirty.
  Core: `platform::render_caption` + `platform::validate_platform_caption`
  + `ExportKind`; commands `platform_export_text` / `platform_validate`;
  copy button label morphs per platform.
- **Unified AI generation runtime (`jobs.rs` + `ai-jobs.js`)**: every GUI
  generation panel (AI theme, SVG component, poster HTML, cloud image,
  ComfyUI t2i/i2i) now runs as a *job* — a registry entry with an id and a
  cancel flag, streaming progress over one `ai-job` event channel. The
  frontend renders a shared console widget (status + elapsed + stop button +
  collapsible stream log, DeepSeek-style thinking indicator). Stop is real:
  the SSE read loop checks the cancel flag between chunks and drops the
  connection; ComfyUI runs additionally POST `/interrupt`. Multiple jobs can
  run concurrently without interfering.
- **Generate-validate-repair as one task table**: theme / svg / poster share
  a single spec-driven loop (system prompt, output extractor, MP-compliance
  validator, bounded retries that feed errors back to the model). The poster
  path gains what it never had: a self-containment gate (no script/iframe/
  link/@import/external url or src) enforced *before* rasterization, with
  violations fed back for repair. Poster prompt moved to the backend and is
  platform-aware.
- **Reasoning-model capability heuristic**: models whose id suggests a
  thinking phase (o1/o3/r1/reasoner/glm-z/qwq/...) start generation with a
  larger token budget; empty-but-truncated replies ladder the budget
  (cap 16384) before failing; `<think>` blocks are stripped. Fixes "AI 主题
  未通过合规校验：AI 输出被 max_tokens 截断" on reasoning-heavy models.
- **Platform registry (`wxwright-core::platform`, PRD §16)**: six platform
  descriptors (WeChat MP / Xiaohongshu / Zhihu / Meta / X / LinkedIn) with
  capabilities (rich text? image-note? API publish?), preset canvas sizes
  and honest capability notes. `wxwright platforms` CLI lists them (JSON in
  `--json` mode). The GUI top bar gains a platform switcher: poster and
  size-studio presets, the AI poster copy style, and the Xiaohongshu
  "export image set" batch action (rasterizes the current poster at every
  preset size into the asset library) all follow the switch. Untouched
  poster templates follow the platform's canvas; edited HTML is preserved.
- **Chart engine**: a ` ```chart ` fenced JSON block (`kind: bar|line|pie`,
  `title`, `labels[]`, `values[]`, optional `unit`) renders as an inline
  self-contained SVG chart (677x430, 6-colour palette) that passes the MP
  validator like any other component - malformed JSON degrades to a plain
  code block. The AI assistant system prompt teaches the schema so models
  can output data visualisations directly.
- Official vendor logos grown to 17 marks: added xAI (official Wikimedia
  SVG, path-traced to 24x24) and Zhipu GLM (official logo PNG embedded as a
  data URI, same path as Agnes).
- WeChat MP API binding UI: the Settings modal is restructured into a
  left-nav layout with four panes (AI Providers / MP API / ComfyUI / About).
  The MP pane binds AppID + AppSecret via `wx_bind` (stored in the OS
  keychain by `wxwright-mp::save_credentials`, file fallback under
  %APPDATA%), shows masked bind status, and supports unbinding.
- Status bar: the compliance-check button moved next to Save (pill styles
  for both) instead of the top toolbar.
- SVG kit colour params (background/text/accent) now ship a native
  `<input type="color">` picker next to the hex field, two-way synced.
- AI landing guidance: inserting/replacing content from the AI drawer
  selects the affected editor range with a one-shot glow, and the preview
  pulses its newest last block once the re-render lands.
- Mozai the writing pet now cross-fades between forms (two stacked layers,
  0.35s opacity ease) instead of popping.
- Official vendor logos: a bundled logo library (Simple Icons, CC0) with 14
  official marks (OpenAI, Anthropic, Google Gemini, DeepSeek, Moonshot Kimi,
  Qwen, Meta, Mistral, Ollama, OpenRouter, Perplexity, HuggingFace, LM Studio,
  xAI-adjacent aliases) rendered inline - zero external requests. Provider
  rows, the model quick-select pill and the model menu all show the official
  mark; keyword auto-match (name/base_url/model) plus an explicit `brand`
  field; custom uploaded logos still override. A vendor preset dropdown in
  the provider form auto-fills name/base URL/model/brand for 13 common
  providers (one click instead of typing).
- MCP tool `wxwright_upload_images` (mmbiz upload decoupled from draft
  creation), closing the gap between the PRD §7 tool contract and the server.
- Test `tool_surface_matches_agent_card`: the MCP implementation, the agent
  card, and the README now fail CI if the tool list drifts apart.

### Changed
- App icons regenerated by a supersampling pipeline (1024 px render ->
  Lanczos3 downsample -> 8-frame ICO) for crisp small sizes.
- Clipboard: the `text/html` rich flavor is attempted on Windows, macOS and
  Linux alike (arboard 3.6 supports all three) and only degrades to plain
  text where the clipboard cannot accept HTML (e.g. headless CI). Previously
  it hard-coded rich copy to Windows only.
- `panic = "unwind"` in the release profile + per-request `catch_unwind` in
  the MCP stdio loop, so one handler panic answers a JSON-RPC error instead
  of dropping the agent's whole session.
- GUI AI theme generation: `max_tokens` 2000 -> 4096, and an empty AI reply
  now reports *why* (length-truncated / content-filter / reasoning-only)
  instead of the useless "AI 返回为空".
- Version normalized to `0.9.0` (workspace + tauri.conf); `repository`
  unified to the `YaoIsAI/wxwright` namespace.

### Fixed
- `.gitignore`: the blanket `assets/` rule was silently excluding the icon
  source-of-truth `assets/icon/master.svg` from commits; re-included it while
  still ignoring runtime asset output.
- Cleared all `clippy -D warnings` lints (manual_clamp, let_unit_value,
  into_iter_on_ref, type_complexity, len_zero, needless_return) so CI is green.

## [0.9.0] - 2026-09-25

First consolidated release: one pure-Rust engine shared by three hosts,
enforcing the official WeChat editor spec with a generate-then-verify
pipeline.

### Added
- **Engine (`wxwright-core`)**: GFM parser (headings/tables/task lists/alert
  cards/TOC/figures/inline code), dialect renderer (`section` + `span[leaf]`,
  all styles inline), TOML theme system (minimal / techblue / magazine),
  syntect-based code highlighting, image pipeline (`data-w`/`data-ratio`,
  base64 inline / mmbiz upload via a swappable `ImageTransport`), clipboard
  payload builder, i18n (en / zh-CN, machine-facing keys stay English).
- **Official spec rule engine** (PRD §5.3): normalizer (auto-fix) + validator
  (detect) for R-1.1 … R-4.4 plus payload-hygiene rules; `data-ignore-width`
  subtree exemption honored on both sides; every rule backed by a
  violation-sample test.
- **CLI** (`wxwright`): convert / validate / fix / copy / image upload / draft
  create|update|list / publish / theme list|new|validate / doctor / mcp serve /
  mcp install / agent-card / login / logout / bench. Exit codes 0/1/2 aligned
  with the official verify CLI; `--json` on every command; stdin `-`;
  `--lang` / `NO_COLOR` / `--no-color`. Credentials via OS keychain with
  env-var override; `publish` requires explicit `--yes`.
- **MCP server** (stdio JSON-RPC): 7 tools, 2 resources (incl. the bilingual
  rule table), a publish-guide prompt; one-click `mcp install` for
  Claude / Cursor / VS Code / OpenCode.
- **Desktop GUI (Tauri 2)**: three-pane layout (article library / editor /
  phone-frame preview), Dark Mode simulation, one-click rich copy, HTML
  export, .md drag-and-drop; local article + asset libraries; AI assistant
  drawer (OpenAI-compatible providers incl. local Ollama / LM Studio, keys in
  the OS keychain, streaming with stop); agent integration panel; AI theme
  generator (auto-validated against the rules); Poster Studio (HTML -> PNG,
  offline); ComfyUI text/image-to-image integration; iPhone/Pixel device
  frames. The GUI binary also answers `mcp serve`.
- **Agent hand-off card** (`agent-card`): paste-into-system-prompt contract,
  snapshot-tested against the real tool surface.
- **Design governance**: single icon master -> platform icons via `icongen`;
  zero-emoji repo scan test; ASCII CLI prefixes; SVG-only icons.
- **CI**: three-platform build/test/clippy/fmt matrix + the official
  `verify-article-structure-spec` puppeteer truth gate; tag-driven
  multi-platform release workflow (Windows NSIS+portable, macOS dmg+CLI
  arm64/x64, Linux deb/AppImage+musl CLI, SHA256SUMS) — see
  `docs/release-automation.md`.
- **Docs**: `agent-integration.md`, `performance.md` (SLO table + local
  `bench`), `manual-test-matrix.md` (four-view regression), README +
  README.zh-CN.

### Known limitations
- Formula rendering keeps LaTeX as styled text (image mode needs a bridge).
- `R-2.1` deep identical-wrapper chains are detected but not auto-unwrapped.
- `--official-check` prints guidance; the puppeteer run itself lives in CI.
- clap help text is English; reports are localized (en / zh-CN).

[Unreleased]: https://github.com/YaoIsAI/wxwright/compare/v0.11.2...HEAD
[0.11.2]: https://github.com/YaoIsAI/wxwright/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/YaoIsAI/wxwright/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/YaoIsAI/wxwright/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/YaoIsAI/wxwright/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/YaoIsAI/wxwright/releases/tag/v0.9.0

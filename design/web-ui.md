# Web UI `[confirmed]`

The browser cockpit for Cogmo: a single-user, self-hosted page that is both a **chat channel** and an **admin surface** over the `Transport` interface. Reference mockup: [web-ui/mockups/ledger-dark.html](web-ui/mockups/ledger-dark.html).

Built: the server, login, streamed chat, and read-only admin screens. Not built, and marked `[proposed]` below: replay on reconnect, editing, live panels, the MEMORY section, the phone layout, login through a gateway's identity header, and passkeys.

## Topology

The web server (raw `node:http` on `0.0.0.0:9090`) runs inside the process that runs the Temporal worker: one process, one container. The connector server, when `CONNECTOR_PORT` is set, is the only other listener ([connectors.md](connectors.md)).

```
ONE Node process (Temporal worker + agent loop + UI server) on :9090
  GET  /health                         liveness status; its checks for a valid session (liveness.md → Surface); HEAD gets the headers, no session lookup
  POST /api/session                    exchange the derived login token for a session cookie
  DELETE /api/session                  log out (delete the session row)
  ALL  /rpc/*                          oRPC handler over the Transport namespaces
  POST /api/chat                       create a conversation -> { conversationId }
  GET  /api/chat/:cid/stream           SSE: web StreamingAdapter writer
  POST /api/chat/:cid                  transport.emit() (inbound user turn)
  ALL  /api/direct/*                   a Direct client's routes, by bearer token, ahead of the CSRF gate (transport/direct-ingress.md)
  *                                    static apps/web/dist via sirv (SPA fallback)
```

## Chat path

The turn reaches the Web UI only through the `DeliveryRouter`.

- **Inbound:** `POST /api/chat/:conversationId` calls `transport.emit()`, which feeds the existing `handle-message`, and answers with the inbound message's id.
- **Outbound:** a `WebUiAdapter` implements the existing `StreamingAdapter` (`openStream(platformAddress, streamKey, opts, conversationId) -> { push, finish, abort }`). The stream route registers the open SSE `ServerResponse` in a process-local map keyed by the per-tab platform address (so tabs never evict one another); `push(event)` writes `data: <json>\n\n` for each `StreamEvent` (`text_delta | thinking_delta | tool_start | tool_result | retract | status`); `finish`/`abort` send a frame that ends the turn and leave the connection open for the next one. It joins the same adapters map the `DeliveryRouter` already fans out to, on a `receive: "all"` web session so every tab watching a conversation gets the response.
- **One stream, one conversation:** a stream is registered with the conversation it was opened for, and every write names its own; a write for another conversation is refused (`WebStreamRegistry.streamFor`). So nothing of one conversation reaches a tab that switched to another, whatever is written. Frames outside the turn's events:

  | Frame | Data | Sent | The tab |
  |-|-|-|-|
  | `ready` | `{ conversationId }` | first on each stream | reads history and what waits for an answer |
  | `turn-start` | the turn's stream key | before the first event of a turn on a stream | shows the events after it as that turn's reply |
  | `turn-end`, `turn-abort` | `{}`, `{ message }` | the turn's stream ended | clears the running indicator |
  | `history-changed` | the conversation id | a turn's exit committed (`persistTurn`, `failTurnAndArm`, `interruptTurn`), to every tab on the conversation (`DeliveryRouter.historyChanged`); or a scheduled skill's result was placed ([skills-runs.md → Scheduled results](skills-runs.md#scheduled-results-confirmed)), a pipeline gate's news was, or a question was asked | reads history and what waits for an answer |
  | `moved` | the conversation id | something is written for the conversation a system move took the tab's session to, while its stream is on another ([sessions.md → Web UI Sessions](transport/sessions.md#web-ui-sessions)) | opens that conversation |

  `turn-start` and the last two carry a bare id, which isn't JSON: a client that doesn't know the name skips the frame.
- **History and the live view:** the chat is history plus the tab's own messages that history doesn't have (`mergeChat`). They meet on ids: a user row names the inbound messages its turn answers, a reply row its turn's stream key. So a stored reply takes the streamed one's place, whole or partial, and keeps the finished tool cards the tab saw. A user row also says whether its turn still owes the reply, so a tab the stream carries nothing to shows the turn running, and one that missed its end stops. A load that fails is tried twice more. **Residual:** a send has no id until it is answered, so a row read first shows beside it until then, and one whose answer is lost stays beside its row until the chat is opened again.
- **A reply's steps:** a live reply and its stored rows both have one bubble per step with text (the first text after a tool's result starts the next step's), so nothing moves when the rows take over. A tool card stands with the step that called it; one of a step without text, in the bubble before it, or in the reply's first. A reply row names the calls that stand with it (`toolUseIds`), but history holds no cards: a reload shows the text alone. **Residual:** a step the stream carries in part reads otherwise until the rows arrive: a tab that lost its stream over a tool's result shows the next step's text in the same bubble, and a step replayed without streaming has its calls but not its text. A stop notice's stored text has no sign before it. When a provider repeats a call's id within a turn, a tab that missed part of the reply can show a card at the wrong one of the steps that share the id.
- **Client reader:** the browser consumes the stream with **`eventsource-client`** (a maintained fetch-based SSE client over the `eventsource-parser` primitive), not native `EventSource` — its custom `fetch` carries cookies/credentials (same-origin sends them by default) and it owns reconnect. Each event maps into `assistant-ui`'s `ExternalStoreRuntime` via a stable `convertMessage`.
- **Durability:** Postgres is the substrate — no external broker. A tab that switches away or disconnects mid-reply and comes back gets the rest live, and the whole reply from history once it is stored. **Residuals:** the part it missed shows only then; a tab away as an iteration starts gets nothing live until the next; one back before the turn has its user row shows it running from the next event; a turn failed from outside its workflow (the lane report, the reconciler) shows running until the next read. `[proposed]` On `Last-Event-ID`, the server replays the missed events, reconstructed from persisted `messages` rows, then resumes the live writer (todo.md → Web UI phase 2b).
- **Shutdown:** the server ends every open stream cleanly before it closes, so the client reconnects to the next process ([infrastructure.md → Shutdown](infrastructure.md#shutdown-confirmed)).

**What replay needs** `[proposed]`: the `StreamEvent` union has an `id` on `tool_start` but not on `tool_result`, so `Last-Event-ID` replay is correct and idempotent only with a **per-turn event sequence assigned at persist time**.

## Admin path

The RPC router serves reads from eleven `Transport` namespaces to a signed-in session (`conversations, questions, profiles, profileClasses, compartments, models, repos, skills, scheduling, mcp, evolution`) through **oRPC**: typed RPC, framework-agnostic over `node:http`. `models.list`, `repos.list` and `mcp.toolBudget` are about the whole install and resolve no user; the rest do. Only `questions.answer` changes anything ([below](#what-waits-for-an-answer)): other editing, live panels and an OpenAPI surface aren't built (`todo.md`).

- The API is **contract-first**: `webContract` (in `packages/contracts`) is the single source of truth — the server `implement`s it, the SPA derives a fully-typed client from it (no hand-authoring). Procedures are thin wrappers: resolve the authenticated `platformUserHandle` **server-side from the session cookie** (never the request body), call the matching `Transport` method, and on a `Result` error throw the single generic `TRANSPORT_ERROR` carrying the `TransportError` code-discriminated union (with structured fields like `profileRefs`, `limit`/`current`) as `data`; the SPA prints the code and the fields. No business logic in the layer.
- **Live admin panels** `[proposed]` (coding-task log tails, status ticks, the evolution feed): oRPC's SSE event-iterator with its Client Retry Plugin for reconnect, one typed mechanism for both request/response and streaming, apart from the chat path above.

## What waits for an answer `[confirmed]`

A conversation's page lists the questions waiting in it, above the composer: each one whole, scrolled if it is long, over its buttons. `questions.waiting` reads them from the rows that wait, so nothing is stored for the browser and a question outlives a restart; it reads the signed-in owner's private conversations only, as history does. A press sends the button's code to `questions.answer`, the same call a Telegram tap makes ([transport/adapters.md](transport/adapters.md)), so the feature that asked checks who answers and for which version. What the page lists and what it may answer go by one condition, `findPageConversation`, which an answer checks where it checks the owner (a checkpoint's, before its tap is sent on); a question the page doesn't list can't be answered from it. The page asks again when it is told of a question, and every ten seconds, which also drops a question answered elsewhere; one decided here goes at once. A checkpoint's answer is applied after the page has acknowledged it, so what became of it, as of a timeout, stands in the conversation's history ([notices.md](transport/notices.md)). Coding plans and pipeline checkpoints are listed.

What belongs to the whole installation is listed on the Agent page instead, above its tables, to the [installation's owner](transport/identity.md#allowlist-enforcement-confirmed) alone; `questions.waiting` reads it when no conversation is named, and the page answers nothing it doesn't list:

- **Every skill deploy that waits for approval** (`waitingDeploys`), a skill draft's included, as its message in a chat asks. One whose version can't be read says so and can only be denied. Disable and Roll back stay under a live deploy's message in a chat. An approval here names no conversation, so a schedule it puts live runs with the default profile.
- **Every MCP tool that changed since it was approved** ([mcp.md](integrations/mcp.md#schema-pins)), with its change whole. One that changed back to what was approved has nothing to show; `/mcp approve` takes it.

After an answer the page reads its tables of MCP servers and skills again.

The Activate button of a pipeline isn't listed, since no row says which conversation asked; nor are a skill draft's cards, which belong to a private Telegram chat ([skill-drafts.md](skill-drafts.md)).

## Auth and bind

Single-user, lock-the-internet-out — not multi-tenant SaaS auth. The gate is an **ordered strategy chain**, fail-closed: a request no strategy recognizes is rejected, which the default all-interfaces bind depends on. The session cookie is the one strategy built. The only unauthenticated routes are `GET` and `HEAD /health`, the static SPA shell/assets, and `POST /api/session`; `/api/direct/*` takes a Direct client's bearer token instead of the cookie; `/health` adds its `checks` only when the session cookie resolves ([liveness.md → Surface](liveness.md#surface-confirmed)).

- **Bind.** `WEB_HOST`/`WEB_PORT` are configurable. Default `WEB_HOST=0.0.0.0` (container convention — required for published ports and orchestrator probes); the security boundary is the publish/proxy layer — `-p 127.0.0.1:9090:9090` (host-loopback only), or no published port plus a `cloudflared` / `tailscale` sidecar reaching the container by service name. App auth is defense-in-depth on top, never the only control. A bare-metal/systemd run with no proxy sets `WEB_HOST=127.0.0.1`.
- **Session — server-side, opaque token.** `POST /api/session` exchanges the login token for an **`httpOnly`, `SameSite=Strict`, `__Host-`-prefixed cookie** carrying a 32-byte CSPRNG opaque token; only its SHA-256 hash lands in `web_sessions`. The cookie carries no claims — the gate hashes it and looks the row up per request, so logout (`DELETE /api/session`) is a row delete. A session lasts `WEB_SESSION_TTL_DAYS`, 30 by default, however much it is used. Listing sessions and logging out everywhere aren't built (`todo.md`). A stateless JWT is deliberately avoided: it can't be revoked.
- **Login token — derived, stored nowhere.** The bootstrap credential is `HKDF(COGMO_MASTER_KEY, "cogmo/web-login-token/v1")` (base64url) — derived at boot, never persisted; the gate compares it in constant time. `cogmo web-token` prints it (deterministic, re-displayable). It changes with the master key, or with a release that bumps the purpose's version (`src/web/auth/login-token.ts`); an operator has no command to rotate it alone (`todo.md`). `POST /api/session` has no rate limit (`todo.md`).
- **Trusted identity header** `[proposed]`. When fronted by a gateway, a header strategy prepends to the chain — but only when the header's origin is proven, never the plaintext header alone. For Cloudflare Access, verify the signed `Cf-Access-Jwt-Assertion` JWT (against Cloudflare's public keys + the configured AUD), not `Cf-Access-Authenticated-User-Email`. Otherwise accept the identity header (`Tailscale-User-Login`, `X-Forwarded-User`) only from a configured trusted source-IP range or with a proxy-injected shared secret. Plaintext-header trust is never enabled on a publicly-reachable bind: an attacker reaching the port directly (a misconfigured publish, a sibling container on the Docker network) could otherwise spoof it and authenticate as the owner.
- **CSRF — no token.** State-changing requests rely on `SameSite=Strict` + strict `Content-Type: application/json` enforcement on every one but `DELETE`, which has no body (an HTML form can't send it; the server never sniffs a non-JSON body) + an origin check: `Sec-Fetch-Site` must be `same-origin`, or `none` for a client that isn't a page; without that header `Origin`'s hostname must match `Host`'s, and a request with neither header is refused; safe methods aren't checked and change nothing but a session's last-used time, except the chat stream: opening it resumes the conversation in that tab's session and closing it closes the session. The origin check is the real defense; the content type is the legacy-browser backstop. When uploads land (not built, `todo.md`; oRPC switches to `multipart/form-data` for `File`/`Blob` inputs), the content-type rule relaxes to apply only when `Sec-Fetch-Site` hasn't already proven same-origin — otherwise legitimate same-origin multipart POSTs would 403.
- **Dev cookie.** `__Host-` + `Secure` aren't honored on plain `http://localhost`; `WEB_INSECURE_COOKIES=1` drops them for local http dev only — prod keeps the hardened cookie.
- Passkeys `[proposed]` (`SimpleWebAuthn`, one credential row) are the upgrade path for direct exposure (`todo.md`).

## Web channel identity

The web channel uses `fixed` identity mode -> the single owner (no per-user resolution needed). Each browser tab mints a per-tab id used as its `platformAddress`, so every tab is its own `channel_session` and can view a different conversation (`/chat/<id>`). A tab opens its session with `receive: "all"`; the `DeliveryRouter` resolves every session on a conversation and fans a streamed response out to each, so multiple tabs watching the same conversation all receive it. The per-tab address also keys the SSE connection map, so tabs never evict one another. The stream's disconnect closes the tab's session and a reconnect opens a new one. A row can outlive its stream, when the process crashes before the close, or when a scheduled fire or a pipeline start rotates the tabs of a user no other channel reaches ([sessions.md → Web UI Sessions](transport/sessions.md#web-ui-sessions)); it stays active until the tab reconnects.

## Monorepo layout

The backend is `apps/server` (its web half in `src/web/` and `src/transport/adapters/web/`), the SPA is `apps/web`, and `packages/contracts` holds what both read: Transport DTOs, the `TransportError` union and its schema, and `webContract`. It ships TypeScript source; tsup bundles it into the server, and the SPA imports it type-only, never server runtime code.

The backend package is named `cogmo` so that `pnpm --filter cogmo deploy` and the Dockerfile resolve. The image's build stage builds the SPA too, and the server serves it from the same port. In dev, Vite proxies the API, except the chat stream, which it can't hold open: the SPA opens that at `VITE_SSE_BASE_URL`, and the server allows it with `WEB_DEV_ALLOW_ORIGIN`.

## Tech stack

| Layer | Choice | Why |
|-|-|-|
| Build | Vite 8 (Rolldown) | Static SPA is the default for an auth-gated dashboard with no SEO; Node 26 clears the engine floor. |
| Framework | React 19 SPA, no SSR/RSC | SSR buys nothing on a self-hosted box and fights the SSE + RPC model. |
| Routing / data | TanStack Router; reads go through a small hook (`use-resource.ts`) | Typed routes; the read-only screens need no cache. |
| Chat runtime | `@assistant-ui/react` `ExternalStoreRuntime` | Zero wire protocol — the `StreamEvent` union flows in unchanged; persistence stays in Postgres. |
| Chat reader | `eventsource-client` (on `eventsource-parser`) | maintained fetch-based SSE client: custom `fetch` (cookies/headers), reconnect + `Last-Event-ID`. |
| Admin API | oRPC | Typed RPC over raw `node:http`, with SSE and OpenAPI there when needed; no backend framework. Internal-only. |
| Components | shadcn/ui copied in on `radix-ui`, decided but not used yet: the components so far are hand-written | Own every line; accessible primitives, total visual control. |
| Server state, tables | TanStack Query (with `@orpc/tanstack-query`), Table and Virtual, for the editing screens, long chat histories and the memory browser; not used yet | A cache for Transport reads; dense grids and virtualized rows. |
| Styling | Tailwind v4 (`@theme`, OKLCH) | One auditable token file is the design-system source of truth. |
| Palette | cmdk | Keyboard-first Cmd+K as the universal action layer. |
| Static serving | sirv | Correct etag/range/SPA-fallback in ~5 KB. |

## Design system — "Ledger"

A warm engineering-document identity that ships **dark by default with a light toggle**, both derived from one OKLCH token set. Product name stays **Cogmo** (cuttlefish mascot); "Ledger" is the theme. No purple, no gradients (the ruled background is drawn with one), no glassmorphism, no glow.

- **Structure** is carried by hairline rules doing table-like work, with no shadows except the command palette's. Density via ruled tables and exact column alignment on an 8px grid, not cards.
- **Type:** IBM Plex Sans (headings/labels/body) + IBM Plex Mono for all data, ids, scores, the tool card, dates — mono-forward, typeset like a spec.
- **Accent:** one disciplined ink-blue, the single structural accent. Trust state uses a restrained meaning-only palette (verified / hinted / retracted), loud enough to scan dense memory rows, silent everywhere else.
- **Motion:** 120-200ms ease-out on state changes only.

The theme selectors in `apps/web/src/styles.css` hold the token values, dark and light, and its Tailwind v4 `@theme` block maps them to utilities; the mockup is a visual reference.

## Information architecture

One keyboard-first app shell (slim left section-nav + content pane) with a cmdk Cmd+K palette as the universal jump/action layer. The screens consolidate into four sections, never a flat list:

| Section | Built | `[proposed]` |
|-|-|-|
| **CHAT** | Center stream, one conversation per tab, with what waits for an answer under it; `/chat` opens the first one | The list of conversations, and a collapsible right inspector (context-window meter + editable core-memory blocks) |
| **MEMORY** | A stub | Hindsight compartment browser, semantic search, trust-tag filters, core-memory blocks, as dense keyboard-navigable rows + a detail drawer, not a card wall |
| **AGENT** | Profiles, models, MCP servers and skills, read-only | Editing: profiles (base prompt / model / toolset / memory scope / voice / streaming), models and providers, MCP servers (add -> approve-server -> approve/reject-tool), skills (enable / approve deploys / view code) |
| **SYSTEM** | Scheduled tasks and the evolution audit, read-only | Coding tasks (worktree/PR status + live log tail), the audit's diff, status |

Setup is a CLI wizard, re-runnable and with a non-interactive mode ([setup.md](setup.md)); there is no web onboarding wizard. Every admin panel renders the `Result` error variant as an explicit inline error row.

**Phone layout** `[proposed]` (`todo.md`): the shell is a fixed grid today. It adapts through Tailwind v4 container queries: the section-nav collapses to a drawer / bottom-tab bar, the right inspector becomes a swipe-up bottom sheet, and dense tables fall back to stacked cards on narrow widths.

An attachment shows as text, and there is no voice (`todo.md` for both).

## Testing

Two test surfaces, split by where the code runs:

- **`apps/server/src/web/`** runs in Node, on ephemeral ports and PGlite.
- **`apps/web/`** — two tiers, split by extension. `.test.ts` is pure logic with no DOM (the chat stream/history converters) and runs in Node. `.test.tsx` is a component or hook test and runs in **real Chromium via Vitest Browser Mode** (Playwright provider), so accessibility roles, focus, and keyboard handling are exercised the way a browser runs them. The `api` oRPC client is mocked at the module boundary. CI runs them in a job of their own.

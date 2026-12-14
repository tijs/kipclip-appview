# Reader redesign: from card voter to newsreader

Status: design settled, implementation in progress on `feat/news-reader`. Scope:
this is a feature of the Kipclip appview, replacing the standalone news
recommender. All production runtime code is TypeScript in this workspace. The
Python prototype lives in the separate `kipclip-news-recommender` repository and
is a reference and experiment sandbox only; it must not be deployed as the
product runtime.

## Settled decisions

| Topic                 | Decision                                                                                     |
| --------------------- | -------------------------------------------------------------------------------------------- |
| Runtime language      | TypeScript for all runtime code; no Go or Python in production                               |
| Runtimes              | Deno for the web appview, Node for the background worker                                     |
| Reader list           | All bookmarks tagged `toread`; Kipclip is the source of truth                                |
| Detail view           | Tap opens detail with skip / less / read / open                                              |
| Open                  | Original article in a new tab                                                                |
| Dismiss (both swipes) | Delete the bookmark in Kipclip                                                               |
| Left swipe (skip)     | No training signal; still recorded in a local seen ledger                                    |
| Right swipe (less)    | Negative training signal                                                                     |
| Read                  | Remove the `toread` tag (no `read` tag exists or is added)                                   |
| Entry into `toread`   | Automatic above one global calibrated score cutoff                                           |
| Cutoff                | Calibrated from past feedback to ~80% precision, shadow period first                         |
| Exploration           | ~10% of the list from uncertain/borderline items                                             |
| Learning              | Tiny LLM, weights-free: example bank + retrieval + isotonic calibration + preference summary |
| Weights               | None per user in v1; fine-tuning is offline only (Phase 8)                                   |
| Compute               | Server-side (Kipclip box); iOS is a thin UI                                                  |
| UI                    | Mobile-first for web and iOS                                                                 |
| Bookmarks             | Public by AT Protocol default; one recommendations opt-in                                    |
| Social signal         | "People you follow bookmarked this", on by default, weighted low by taste agreement          |
| Email input           | Comail private Space via one atproto OAuth; per-user feature flag                            |
| Privacy promise       | "Kipclip processes your data but never trains across users without opt-in"                   |

## Target architecture

```
Comail Space (OAuth, TS) ──► ingestion worker ──► content cache (libSQL/SQLite)
                                                       │
Follow graph + public bookmarks (mirror) ──► social feature
                                                       ▼
                                          LLM ranker (weights-free, TS)
                                          example bank + retrieval
                                          preference summary
                                          isotonic calibration
                                                       │
                                ┌──────────────────────┼──────────────────────┐
                                ▼                      ▼                      ▼
                       auto-save gate          reader ordering         explanation
                       (save to toread)        (list + detail)
                                │                      │
                                ▼                      ▼
                        Kipclip writes  ◄──── reader actions (open/read/skip/less)
                        (PDS via OAuth)
```

The appview stays on Deno/Hono/React. The background worker runs on Node so
native bindings (llama.cpp, ONNX) are available. Shared TypeScript packages hold
the ranker, calibration, example bank and types. The existing linear model in
this repo remains a shadow baseline until the LLM ranker beats it on a frozen,
time-ordered holdout.

## Product surfaces

The model runs server-side for both surfaces, so the iOS app is a thin client.

| Capability                              | Web (Kipclip) | iOS (Kipclip app) |
| --------------------------------------- | ------------- | ----------------- |
| Manage bookmarks and tags               | yes           | yes               |
| Reader list and detail                  | yes           | yes               |
| Record signals (open/read/skip/less)    | yes           | yes               |
| Settings, export/delete learning data   | yes           | yes               |
| Share extension / share destination     | no            | yes               |
| Offline reading cache                   | no            | yes               |
| Background refresh and notifications    | no            | yes               |
| Swipe gestures and native reader polish | limited       | yes               |

Premium is sold on the web only; the iOS app has no purchase call to action and
unlocks features on sign-in. Web stays genuinely useful standalone: it can read,
manage and record signals even without the app.

## Sequence and checkpoints

Risk-first: anything with an external unknown comes first, so a blocker surfaces
while there is still time to change course. The numbered phases below are
detailed specs; execute them in this order.

| #  | Checkpoint                    | Why here                                                              | Done when                                                       | Status                                                                                                                                                                                                    |
| -- | ----------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C0 | Harness seed (Phase 0)        | cheap, and every ranking decision depends on it                       | baseline numbers on the frozen holdout                          | done: `lib/reader/evaluation.ts`, `scripts/reader-eval.ts`; baseline run on 393 real rows (8 splits)                                                                                                      |
| C1 | Comail access spike (Phase 6) | hardest external dependency: OAuth scope, space type, SDK, connect UI | one real message read through the connect flow with the flag on | done: Space scope, per-DID allowlist, `/connect/comail`, settings card, Space reader, and a live read of 5 real mail records from `at:space/did:plc:aq7owa5y7ndc2hzjz37wy7ma/email.atmos.mailbox/primary` |
| C2 | Ranker core (Phase 1)         | core product value                                                    | beats baseline on precision@10; shadow logs clean               | core done: example bank, retrieval, bounded prompt, response parsing, cached rankings, signals, llama.cpp adapter and ranking worker; shadow run on real mail pending                                     |
| C3 | Reader UI (Phase 2)           | large but well understood                                             | mobile smoke test; durable actions                              | done: mobile-first list/detail with read/skip/less/open, swipe skip/less, ranked ordering, durable action queue; smoke tested at 430x932 against disposable bookmarks                                     |
| C4 | Write-back (Phase 3)          | destructive, needs care                                               | idempotent delete/untag with undo verified                      | done: verified untag/delete, action service and route, durable queue with retry/recovery, undo toast for dismissals                                                                                       |
| C5 | Auto-save gate (Phase 4)      | depends on C2 and C4                                                  | shadow precision at or above 80%                                | core done: calibration, exploration, the gate, durable shadow decisions and precision in `lib/reader/`; real-mail shadow precision pending                                                                |
| C6 | Social signal (Phase 5)       | additive                                                              | no precision loss; toggle restores                              | data path done: agreement weighting plus follow and public-bookmark ingestion (`lib/social/`); ranking integration pending                                                                                |
| C7 | iOS contract (Phase 7)        | integration last                                                      | versioned contract; no purchase CTA                             | done: `shared/reader-contract.ts` with validation, wired into the reader route                                                                                                                            |
| C8 | Offline fine-tuning (Phase 8) | only after plateau                                                    | beats weights-free on the holdout                               | not started                                                                                                                                                                                               |

Notes:

- C1 may legitimately end "blocked" (the space scope is refused, or the Space
  authority will not grant access). That is exactly why it is first: the IMAP
  fallback keeps the product shippable.
- C0 and C1 touch different code and can run in parallel.
- Each checkpoint produces a Kiem note with the evidence (test output, live
  read, measurement), so the next session can resume without re-deriving it.
- 2026-12-13: after re-consent against the new PDS, the real-mailbox shadow run
  read 5 messages, extracted 37 candidates and ranked all 37 with 0 model
  failures (llama.cpp Qwen3-1.7B on the Kipclip box). Gate decisions were logged
  in shadow only; precision is pending feedback (0 labelled samples), so live
  saves stay disabled until calibration has enough scored labels.

## Cross-cutting rules

- Never write to the PDS before the local decision is durable, and never report
  a write as done before reading it back.
- Article text is untrusted input. It is delimited, never executed, and the
  model has no tools.
- Every ranking decision is cached with model id, prompt hash and output, so
  results are reproducible and auditable.
- Feature flags gate each phase; the old card UI and linear ranker remain until
  the new path is verified.
- Personal data (state, prompts, model outputs) stays outside the repository.
- Tests run offline with mocked external services.
- No second production runtime: Deno and Node only, both TypeScript.

---

## Phase 0 - Measurement harness (TypeScript)

Goal: decide with numbers before changing behavior.

- Port the evaluation ideas of `evaluation.py` to a TypeScript script in the
  Kipclip workspace: precision@k, recall of positives, NDCG, with time-ordered
  and URL-disjoint splits.
- Snapshot the current workflow state locally as a frozen holdout (never
  committed).
- Record the current semantic-only model as the baseline.

Exit criteria: reproducible baseline numbers and a single command that evaluates
any ranker against the same holdout.

Risks: 468 labels with 91 positives means wide confidence intervals. Report
variance, not just point estimates.

## Phase 1 - LLM ranker (weights-free, TypeScript)

New package `ranker` in the Kipclip workspace.

- **Example bank**: normalize and dedupe labeled history; store title, excerpt,
  label and source. Retrieve ~12 anchors per candidate by embedding similarity,
  balanced 6 positive / 6 negative.
- **Prompt**: editable preference summary, anchors, then candidate (title,
  source, excerpt, bounded body). Structured JSON output
  `{score, tags, reason}`. Temperature 0.
- **Runtime**: `node-llama-cpp` or an HTTP call to a llama.cpp server on the
  Kipclip box; model path and context size in config.
- **Calibration**: isotonic regression from LLM score to P(up/read), fitted on
  history, stored as a small JSON artifact.
- **Preference summary**: `preference-summary.md` in the user's data, editable;
  a nightly reflection step proposes a rewrite from recent feedback.
- **Caching**: key = model id + prompt hash; store output and timestamp.
- **Shadow mode**: compute and log LLM scores for the reader list while serving
  the existing ordering.

Exit criteria: on the frozen holdout, the LLM ranker beats the baseline on
precision@10; shadow logs show no pathological scores; prompt-injection tests
pass.

Risks: 0.6B vs 1.7B quality, 4-core latency, context length with anchors.
Benchmark both sizes and a small cross-encoder.

## Phase 2 - Reader UI (web, mobile-first)

- **Sync**: read `toread` bookmarks from the mirror, join to local metadata by
  normalized URL, lazily fetch content for unknown items.
- **Endpoints**:
  - `GET /api/reader` - ordered list (score, source, title, status).
  - `GET /api/reader/<id>` - detail: extracted text, image, original URL.
  - `POST /api/reader/action` - `open`, `read`, `skip`, `less`.
- **UI**: list view and detail view; open in a new tab; swipe left = skip, right
  = less; read button in detail. Keep the old card UI behind a flag.
- **Local only**: actions are recorded in the ledger in this phase; no Kipclip
  writes yet.

Exit criteria: mobile browser smoke test of list, detail, both swipes and read;
impression and action logs durable across reload.

Risks: long lists and content-fetch latency; virtualize the list and fetch
content on demand.

## Phase 3 - Kipclip write-back

- Use the appview's existing authenticated PDS writes; add verified
  delete-bookmark and remove-`toread`-tag operations with readback.
- Generalize the durable job protocol to deletion/untag jobs: fsync before ack,
  background worker, pending/failed/saved states, retry, restart recovery.
- `read` -> untag; `skip`/`less` -> delete. Keep a seen ledger so a skipped
  article is never re-saved.
- Undo window and a restore path for a mistaken dismiss.

Exit criteria: mocked-PDS tests for idempotency, partial failure and recovery; a
live test on a disposable bookmark.

Risks: destructive writes to a real collection. The undo path and readback
verification are mandatory.

## Phase 4 - Auto-save gate

- After ranking an issue, enqueue verified saves for articles above the
  calibrated cutoff through the durable job worker.
- Shadow first: log would-save decisions for one week and compare against what
  you actually read; then enable.
- Include the 10% exploration share from borderline items.
- One global cutoff from calibration; no per-issue quota. Config file with the
  precision target.

Exit criteria: shadow precision at or above 80%; no duplicate or unverifiable
saves; disable switch works.

Risks: feedback-loop bias toward the model's own picks; the exploration share
and the retained review surface mitigate it.

## Phase 5 - Social signal

- Use the existing bookmark mirror and follow graph; no new ingestion.
- Feature: similarity-weighted agreement (did you like what they bookmarked?),
  not raw counts.
- On by default within the recommendations opt-in, with a toggle; low weight
  until it proves useful.
- Exclude self, dedupe, and cap any single account's influence.

Exit criteria: offline evaluation shows the signal does not hurt precision at
the gate; toggle off restores the previous ordering exactly.

## Phase 6 - Comail input (atproto OAuth + Space access)

Read mail from the Comail Space with one OAuth consent. No Comail-issued
credentials: Spaces are access-controlled atproto repositories, and any app with
access can read their records.

- OAuth scopes such as `space:<spaceType>?authority=*&action=read`
  (`authority=self` for your own spaces, `*` for spaces you are a member of;
  `manage=create` to create one).
- Read with the reference TypeScript SDK `@atproto/lex-space`, in the Node
  worker. (The Python `space_adapter.py` in this repo is a prototype boundary
  only.)
- Space policies are `personalspace` (authority only), `memberspace` (authority
  plus invited members) or `managedspace` (an app handles access).
- Per-user feature flag, enabled for Tijs only for the foreseeable future.
- Verify the Comail space type, authority and skey; a personal Space under your
  DID needs only OAuth consent, a member Space needs membership.
- Spaces are access control, not encryption: the PDS and any app with access
  process readable content.

Exit criteria: mocked-space tests; a live read of one message with the flag on;
flag off leaves the previous path untouched.

### Connect flow

1. Settings (`frontend/components/Settings.tsx`) shows "Comail mail" with a
   Connect button, gated by the per-user feature flag.
2. Connect starts an OAuth authorization that includes
   `space:<COMAIL_SPACE_TYPE>?authority=*&action=read` (or `authority=self` when
   the user is the Space authority). `spaceType` is required and has no
   wildcard, so it comes from configuration once discovered (e.g. with pdsls and
   the user's login).
3. The current `/login` handler passes only the client-wide scope. The connect
   flow therefore needs either a scope override in the login handler of
   `atproto-oauth`, or a dedicated Kipclip route that calls
   `oauthClient.authorize(handle, { scope: extendedScope })` directly.
4. The PDS shows a consent screen; the callback stores the new session. This is
   a re-authorization, not a silent upgrade: existing sessions keep their old
   scope until consent.
5. Kipclip records the connection in user settings: space type, authority, skey,
   granted scopes, timestamp. Disconnect removes it and the flag; the grant can
   also be revoked at the PDS.
6. The iOS client uses the same session, so there is one grant per user.

No end-to-end encryption: the PDS and any app with Space access read the
content. The privacy promise is processing without cross-user training.

Implemented in the `feat/news-reader` worktree: `lib/space-reader.ts` and
`tests/space-reader.test.ts` (bounded reads, validated URIs, OAuth scope helper,
real SDK reader opened offline; full suite green). A live read still needs an
OAuth grant with a space scope and the Comail space coordinates.

## Phase 7 - iOS client contract

- Define the reader API as a versioned contract (list, detail, actions, sync
  cursor, auth).
- The iOS app is a thin client: reader UI, share extension, offline cache,
  notifications. No model on device.
- Purchase flow stays on the web; no purchase CTA in the app. Verify current App
  Store reader-app rules before shipping.

## Phase 8 - Offline fine-tuning and distillation

Nothing here runs in the request path. The runtime only ever loads released
artifacts.

- **Entry gate**: only after ~1.5k+ labels and only if the weights-free ranker
  has plateaued on the frozen holdout.
- **Dataset export**: normalized, deduped, time-stamped labels plus cached LLM
  judgments. Per-user data stays isolated; no cross-user training without
  opt-in.
- **Candidates**: distill LLM judgments into a small encoder/reranker, a LoRA on
  the 0.6B, and per-user adapters only if measurements justify them.
- **Evaluation**: same time-ordered holdout, precision@10 and calibration
  (Brier), variance across seeds, no leakage. Must beat the weights-free ranker
  before rollout.
- **Artifacts**: versioned, with provenance and a model card, pinned exactly
  like the embedding revision is today; instant rollback.
- **Rollout**: shadow -> feature flag -> compare -> keep or revert.
- **Privacy and ownership**: per-user models are user data (exportable,
  deletable); no on-device training; no training in the request path.

---

## Learning data model

Per user, stored privately (in the user's Space when private spaces are ready,
in the appview DB until then):

- `signal`: article id/URL, action (`open`/`read`/`skip`/`less`), timestamp,
  model version and score at decision time.
- `label`: the strong label derived from a signal (`read` positive, `less`
  negative, `skip` neutral).
- `example`: normalized title, excerpt, content hash and label, used for
  retrieval.
- `calibration`: isotonic points, model version, fit timestamp.
- `preference-summary`: text, version, whether the user edited it.
- `ranking`: cached score per article with model id, prompt hash, raw and
  calibrated score.
- `connection`: Comail Space reference and granted scopes.

Every item is exportable and deletable by the user, and none is shared across
users without opt-in.

## API contract (web and iOS)

Versioned, authenticated with the existing session:

- `GET /api/reader?cursor=&sort=rank|new` - items with id, title, source,
  status, raw and calibrated score.
- `GET /api/reader/:id` - detail: extracted text, image, original URL,
  explanation.
- `POST /api/reader/actions` - `{ id, action: open|read|skip|less }`.
- `GET /api/reader/dismissed?offset=&limit=` and
  `POST /api/reader/dismissed/:id/restore`.
- `GET /api/comail/status`, `POST /api/comail/connect`,
  `POST /api/comail/disconnect`.
- `GET /api/learning/export`, `DELETE /api/learning`.

## Metrics

Precision@k and recall on the holdout, save precision at the gate, read
completion, dismiss and undo rates, p95 ranking latency, and the model version
that produced each decision.

---

## Open dependencies

- Comail/atproto: confirm the Space authority DID, space type and the OAuth
  scopes needed to read the mail Space.
- Kipclip: product hosting, premium accounts, and the private-space direction
  for bookmarks.
- App Store: reader-app rules for the web-purchase model.

## Rollout

1. C0 (harness) and C1 (Comail spike) in parallel; C1 decides the OAuth path or
   the IMAP fallback.
2. C2 ranker in shadow while C3 builds the reader UI behind a flag.
3. C4 write-back with undo, then C5 auto-save gate in shadow before enabling.
4. C6 social signal, then C7 iOS contract and client.
5. C8 only after the weights-free system plateaus.

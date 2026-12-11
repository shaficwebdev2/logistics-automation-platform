# Growing this V1 into the build manual

The *Logistics Automation Complete Build Manual v1.0* describes a multi-tenant SaaS: Python/FastAPI, Postgres and Supabase, queues and workers, WhatsApp and email intake, shipment grouping, XML and CSV output. This repository is a **single-client V1 slice**, written in plain Node with files on disk. Most of what the manual lists is not here, and that is expected. This note says what carries over, what will be thrown away, and which rules to keep so that growing doesn't mean rewriting the parts that took the longest to get right.

## The honest part first

The manual's last paragraph says: *do not begin by building every screen; build the trust foundation first* (tenant isolation, durable intake, provenance, versioned data, guarded state transitions). This V1 did the opposite. It started from the intelligence layer (extraction) and the review screen, with a simple store underneath.

That was a reasonable way to get something a client can look at. It also means **the foundation does not exist yet**, and the longer the file store is stretched, the more expensive the move becomes. The rule of thumb:

> Until a client signs, improve extraction and the demo. When one signs, **port the logic into the manual's foundation**; do not keep scaling the Node file store.

Three things will fail first if you ignore that: a second client (nothing here knows what a tenant is), a second server instance (the document index and sessions live in one process's memory), and a disk or restart problem (originals and records are plain files on one disk).

## What carries over unchanged

These are the parts with real value, and they are written so they can move.

| Part | Where | Why it carries over |
|---|---|---|
| Field extraction rules and label handling | `src/extract.js`, `src/layout.js`, `src/schemas.js` | Pure functions from "words with positions" to "candidate fields with evidence". No files, network or processes. They can be ported to Python line by line, or called as-is from a worker. |
| Containers, seals, packages, weights | `src/containers.js` | Same: words in, rows out. |
| Validation and field statuses | `src/evaluate.js`, `src/parsers.js` | Check digits, date and number rules, reconciliation of container weights against the printed total. |
| Classification | `src/classify.js` | Type, confidence, "not supported yet" and mixed-file flags. |
| Review and approval semantics | `src/review.js`, `src/fields.js` | Stale-edit rejection by revision, override only with a reason, approval = frozen, fingerprinted snapshot, tamper check. These are the manual's §15–16 rules in miniature. |
| The tests | `test/*.test.js` | 237 tests, with the extraction tests written against fake pages. They become the **regression suite** the manual asks for (§12 "regression-test every change", §27). Port them with the code. |
| The sample documents | `demo/documents/` | Fixed inputs with known right answers. |
| The CSV template idea | `src/export.js`, `csv-v1` | Versioned template, formula-safe, numbers as numbers, checksum per export. The manual wants this exact discipline (§18). |
| The evaluation harness | `eval/run.js` | The "silent error" count is the right metric for §28. |

**The seam to protect:** `extractFromPages(pages, docType, classification)` in `src/pipeline.js` takes already-read words and returns fields. Everything above is reachable only through it. Keep it that way.

## What gets replaced

| V1 today | Manual target | Notes |
|---|---|---|
| Files in `DATA_DIR`, in-memory index (`src/store.js`) | PostgreSQL for records, private object storage for bytes (§4, §8) | Replace the store behind the same small interface (save/load record, list summaries, write original). Don't let new code reach for files directly. |
| Built-in accounts and sessions (`src/auth.js`) | Supabase Auth plus memberships and permissions in tables (§7) | The app already asks only `authenticate()` and `can(identity, permission)`. |
| One background process per read (`src/worker.js`, `src/documents.js`) | Durable queue, outbox, leases, idempotent workers (§19) | The V1 rule "save first, read later, retry up to 3, recover on start" is the same contract in a smaller box. |
| In-memory rate limits (`src/limits.js`) | Shared store or gateway limits | |
| Plain HTTP server, vanilla JS front end | FastAPI + React/TypeScript (§4) | The UI is a throwaway client of a small JSON API. Rebuild it, keep the behaviours (see "Review screen rules" below). |
| `tesseract` + `pdftotext` through `src/tools.js`, and (v0.6.0) optional ImageMagick image preparation in `src/imageprep.js` | OCR/layout provider chosen by benchmark (§4, §31) | `textsource.js` is the only file that knows how words are obtained, and `imageprep.js` is the only file that knows how a photo is made readable (rotate, deskew, resize). Both are I/O modules and stay out of the pure domain code. Swapping either must not change the shape of `pages` (words with boxes and confidence). In a managed OCR service (Textract, Document AI, Azure) the rotation and deskew step usually comes built in: keep `imageprep.js` only as the fallback or the pre-check. |
| `scripts/backup.js` | Coordinated DB + storage backups, restore drills (§25) | Keep the *idea*: verify before trusting, restore into an empty place. |

## Naming that will need a map

Keep these in mind when porting so nothing is silently re-meant.

**Permissions** (`src/auth.js`) to the manual's (§7):

| V1 | Manual |
|---|---|
| `documents.read` | `documents.read` (and `documents.download` for the original file) |
| `documents.upload` | intake permission (§10, manual upload intent) |
| `field.edit` | `review.correct` |
| `validation.override` | `validation.override_blocker` |
| `document.approve` | `shipment.approve` |
| `export.csv` | `outputs.generate`, `outputs.download` |
| `document.delete` | no direct match: retention and deletion process (§23) |
| `users.manage` | `users.manage`, `tenant.manage` |

V1 roles are just permission bundles, as the manual requires. Don't add checks like "if role is approver". Check the permission.

**States** (V1 has four) to the manual's machine (§14):

| V1 `state` | Manual |
|---|---|
| `processing` | RECEIVED, STORED, PREPARING, CLASSIFIED, EXTRACTING |
| `in_review` | PENDING_REVIEW, MISSING_INFORMATION, VALIDATION_BLOCKED, CLASSIFICATION_REVIEW |
| `approved` | APPROVED |
| `failed` | an exception record with category, retry eligibility and a safe customer message (§20) |
| (none) | GROUPING_REVIEW, RECONCILIATION, OUTPUT_QUEUED, OUTPUT_GENERATING, OUTPUT_READY, OUTPUT_FAILED |

**Field statuses** to the manual's missing/confidence vocabulary (§12):

| V1 | Manual idea |
|---|---|
| `verified` | PRESENT, and an independent check passed |
| `confirm` ("Please confirm") | PRESENT, no independent check possible |
| `review` | AMBIGUOUS, UNREADABLE or failed check, with the reason text |
| `missing` | MISSING (required and not found) |
| `empty` | optional and not present |

V1 does not yet separate "not on the document" (NOT_PRESENT_IN_SOURCE) from "we couldn't read it" (UNREADABLE). The manual says those must be distinct, so add that distinction when the canonical model is built.

## Rules to keep while the code grows

1. **Keep the domain modules free of I/O.** `extract`, `layout`, `containers`, `evaluate`, `classify`, `parsers`, `schemas`, `fields`, `review` (crypto only), `export` and the pure part of `pipeline` import no `fs`, `http` or `child_process`. A one-line grep is the test. If one of them starts needing a file, the file read belongs in the caller.
2. **Add "tenant" at the store boundary only.** Every store call takes a tenant and never trusts one from the browser (§7). Do not thread tenant through the extraction functions; they don't need it.
3. **Bump `EXTRACTOR_VERSION` (`src/review.js`) on every rule change** that can alter output. It is stamped on each record, which is what lets you answer "which rules produced this value?" (§12, §26 traceability). It went from `rules-0.1` to `rules-0.2` in v0.5.1, to `rules-0.3` in v0.5.2 and to `rules-0.4` in v0.6.0 (image preparation changes what OCR sees, so the same photo can now give different values).
4. **Keep rules declarative.** Labels, stop-words and table headings are lists in `src/schemas.js` (`SCHEMAS`, `STOP_LABELS`, `TABLE_HEADERS`). Prefer adding a line there to adding an `if`. This is what lets a per-customer *configuration* replace a per-customer *fork* (§2, "SaaS model").
5. **Never silently choose between conflicting values** (§15, §13). When a row shows two weights and the column heading doesn't settle it, the field is flagged. Don't "improve" accuracy by picking the larger one. Ask a person.
6. **Evidence is not optional.** Each candidate keeps its page, box, source text, method and confidence. When the highlight can't be drawn the screen says why, and never invents one (§15).
7. **Never claim XML, submission or customs acceptance** in the UI, the docs or a sales conversation, until the official URA/ASYCUDA artifacts have been obtained and the profile validated (§17, §31). The permitted V1 wording is "XML generated and locally validated; ready for customer download".
8. **Approved means frozen.** Later corrections create a new revision and need a new approval; they never edit the approved snapshot (§9, §16). Keep the fingerprint check and the export block.
9. **Add a regression test with every extraction fix**, written first against the failing layout. The v0.5.1 tests were also run against the original source to confirm they fail there.

## Review screen rules (carry into any rewrite)

From the manual §15, and already behaving this way:

- Left side: the actual received file, never a reconstruction. Right side: field, original candidate, confidence, evidence, warnings, correction history.
- Selecting a field highlights its source region. No coordinates means no highlight and a stated reason.
- On a phone, the document and the fields are stacked, and the selected field/page context is kept. Since v0.5.1 the page viewer stays pinned at the top while you scroll the fields. Since v0.6.0 a bar pinned at the bottom holds progress, **Next issue** (also the N key) and **Approve**, and a focused field is kept clear of both pinned areas (WCAG 2.2 *Focus Not Obscured*). That is the manual's "exception-first" review in its simplest form: the person is taken to the next thing that needs them, not shown a list to hunt through.
- "Saved" is never shown as "approved". Approved fields read *Approved*, the rest *Please confirm*.

## Roadmap, in the manual's order

The manual's own phase order (§30) is the right guide. Mapped to this code:

| Phase | What it means for this repository |
|---|---|
| 0 Evidence | Use the client demo (`demo/README.md`) to collect their real documents, spreadsheet layout, and the customs/XML question. Nothing below is worth building before this. |
| 1 Foundation | New project: Postgres schema, tenants, memberships, permissions, storage policies, CI. Port `src/*` domain modules and tests into it. |
| 2 Intake | Upload first (as today), then email *or* WhatsApp (pick one pilot channel), outbox, queue, dedupe. |
| 3 Intelligence | Rebuild classification/extraction on the foundation; run the evaluation on the client's documents; image cleanup for photos. |
| 4 Shipment | Grouping, MBL/HBL, reconciliation, conflicts. *Safe default: route grouping to a person, don't auto-merge* (§13). |
| 5 Human operations | Review workspace on the new API, concurrency, notes, assignments. |
| 6 Outputs | CSV templates in the client's layout; XML only after Phase 0 yields the official artifacts. |
| 7–8 | Super-admin, onboarding, notifications, usage, load, security, backup drills. |

## What is deliberately not here

Tenancy, WhatsApp, email, shipment grouping, MBL/HBL hierarchy, invoice line items, XML, missing-information requests, notifications, a customer dashboard, a super-admin console, object storage, a managed queue. They are the roadmap, not defects. The README's "Against the build manual" table tracks each one.

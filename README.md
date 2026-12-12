# logistics-intake (v0.6.0: reads photos and scans, faster review)

Reads shipping documents (PDF, PNG, JPG), extracts the key fields with evidence, checks them,
shows the document next to the fields for a person to review, and exports approved documents
as CSV. One client, simple built-in accounts, local files. **Pilot/demo build, not production.**

This is the **V1 slice** of the larger *Logistics Automation Complete Build Manual*. What carries over, what
gets replaced, and what to keep protecting is in [`docs/GROWING-INTO-THE-MANUAL.md`](docs/GROWING-INTO-THE-MANUAL.md).
Showing it to a client: [`demo/README.md`](demo/README.md) (script, five fictional sample documents, what not to claim).

## Run it (Termux)
Needs Node 20+ and two system tools (new dependencies, install only after you agree):

    pkg install poppler tesseract
    tesseract --list-langs        # must list "eng"

A third tool is **optional but strongly recommended** if people will send phone photos: ImageMagick.

    pkg install imagemagick
    magick -version               # or: convert -version

Without it the app still runs and still reads PDFs exactly as before. Photos are then read as they come, and
a photo that is sideways or upside down is **detected and flagged** ("take the photo again, or send a PDF")
instead of being turned upright. Set `PREP_DISABLE=1` to switch photo preparation off even when it is installed.

Then, from this folder:

    npm start                     # http://localhost:8080

No `npm install` is needed: there are no npm packages.

## What v0.6.0 changed (photos and scans, and a faster review screen)

**Reading photos.** Before, a sideways, upside-down or slightly crooked photo usually produced nothing, or the wrong document type. Now (when ImageMagick is installed) every image is prepared before OCR (`src/imageprep.js`):
- it applies the phone's rotation flag, flattens transparency, and scales to a working size that OCR reads well (about 3000 px on the long side, `PREP_LONG_SIDE` to change it);
- it asks Tesseract which way up the page is and turns it (90, 180 or 270 degrees) when it is confident; a photo that was turned says so in a notice, so the person checks the page image next to the fields;
- it straightens a slightly crooked page, adds a white margin, and OCRs a clean grey copy. The page image shown to the person is a separate colour copy, with the highlight boxes matching it.
- Without ImageMagick, sideways photos are still detected (rotation flag or Tesseract) and a warning is shown.
- When container weights add up to *less* than the printed total, the reason now says a container row may have been missed ("compare the container list with the page"). Found because a skewed photo once dropped the first row.

**Measured on a synthetic stress pack** (`demo/stress/`, rebuilt by `demo/source/make-stress-pack.js`; scored by `node eval/stress.js demo/stress`): the three sample documents (bill of lading, invoice, packing list) damaged nine ways: clean scan, 3 and 6 degrees crooked, sideways, upside down, phone rotation flag, WhatsApp-style compression, phone photo with shadow and blur, faded print. 27 files, 360 fields with a known answer.

| | v0.5.2 | v0.6.0 |
|---|---|---|
| Fields read correctly | 45% | **90%** |
| Silent errors (wrong and not flagged) | 9 | **1** |
| Files given the wrong document type | 9 of 27 | **0 of 27** |

By damage type, v0.6.0 reads 95% of fields on a clean scan, sideways, upside-down and phone-flag files, 88% at 6 degrees crooked, 83% faded, and **75% on the phone-photo variant, the weakest**. The weak ones are flagged or "not found" rather than silently wrong, except the one remaining silent error (the first container row of a packing list at 6 degrees). Time: about 3 to 6 seconds per photo and 10 to 12 for the phone-photo variant on the machine this was built on; a phone running Termux will be slower.

**What those numbers are not.** The pack is made by damaging three clean documents on purpose. It is not the client's paper. Real photos have fingers, creases, glare and layouts this app has never seen. Use it to see that a change helped or hurt; do not quote it to a client as an accuracy figure.

**The review screen.**
- A bar pinned to the bottom shows progress ("1 of 4 resolved"), **Next issue** and **Approve**, so you never scroll back up to approve. **Next issue** jumps to the next field that needs a person, scrolls it into view, highlights its place on the page and focuses it; the **N** key does the same, except while typing in a field.
- "All fields / To resolve" narrows the list to what still needs a person.
- Saving or accepting says "Saved: Vessel" / "Accepted: …" in a screen-reader-friendly status line.
- An empty list says what to do. Numbers use fixed-width digits so columns of figures line up.
- A focused field is never hidden behind the pinned page image or the bar (checked by hit-testing 58 tab stops at 1280 px and 390 px), and scrolling is instant when the device asks for reduced motion.
- **Bug fixed:** if an approval or a save was refused (for example, someone else changed the document), the message was written and then wiped by the redraw, so nothing explained why. It now stays.
- 27 new tests (237 in total); the new screen tests fail on the v0.5.2 screen. `EXTRACTOR_VERSION` is now `rules-0.4`.

**Not verified:** real client documents; a real phone or Safari (only headless Chromium); the accuracy table below (still `rules-0.1`); Docker (the `Dockerfile` now installs ImageMagick and has an entry point for Render, but the image has still never been built; see `docs/DEPLOY-RENDER.md`). One existing test (`kill -9 while a document is being read`) fails about one run in three: it is a test-timing problem with a leftover OCR process after a forced kill, present before v0.6.0, and normal stops are not affected.

## What v0.5.2 changed (a consistency pass the morning of a client demo)
- **Classifier:** a long file (4 or more pages, or over 1,500 words) with no title in its opening words is no longer called a bill of lading, invoice or packing list just because it uses their words. It goes to a person ("type not recognised"). Found by feeding the build manual itself to the app: part 1 was classed as a bill of lading with "high" confidence. A real document that names itself still classifies however long its terms run. `EXTRACTOR_VERSION` is now `rules-0.3`.
- **History** no longer shows internal codes (`document.read`) or field keys (`container.1.number`); it shows "Read" and "Container number".
- **Times** read "8 Dec 2026, 09:23" instead of the phone's regional format (where `8/12` could mean 8 December or 12 August).
- **Wording:** accepting a flagged value is "Accepted by you" (it was "Confirmed by you", which clashed with the "Please confirm" status); the dashboard tile is "Awaiting approval" (it also counts fast-lane documents, so "Needs attention" would have been wrong); the error screen's way back reads "← All documents" like everywhere else; the browser tab names the screen.
- **Phone:** buttons, tabs and inputs are at least 44 px tall (they were 31 to 40). Keyboard focus is visible everywhere, including on the upload box. The small chips now pass AA contrast.
- 11 new tests (210 in total). All but two guards fail on v0.5.1.
- Not done on purpose: reassigning colours (purple and blue each carry two meanings), tokenising the remaining hex colours, dark mode, and the heading order on the document screen.

## What v0.5.1 changed (found by running it the way a client would)
Every document in `demo/documents/` was run end to end and the screens were exercised in a headless browser at desktop and phone width. Fixed:
- **Invoice number and date were missed** when the label sat in a box with no colon ("Invoice No" above the value). They are found now, and a bare "Date" heading is still not taken as the invoice date.
- **Packing-list Shipper and Consignee swallowed the table below them.** A party block now stops at a table heading (Container, Packages, Weight, and so on), and a party value that contains container, weight or package figures is flagged.
- **A package count could be confused with seal digits** ("320 bags" next to a seal number).
- **A total under a column heading** (a label that heads a column of several rows) could be read as the document total from its first row. It is now flagged, and a labelled total elsewhere on the page wins over it.
- **Container gross weight** reads the *Gross* column when a row has both net and gross; with two weights and no column to decide, it is flagged instead of picking one.
- **Bill-of-lading text layers** now reach the fast lane when every weight reconciles with the printed total.
- **Screens:** long file names wrap instead of breaking mid-word; the list no longer shows the dropdown text "Choose type…" as if it were a document type (it shows nothing while reading, and "Type not recognised" when it is); approved documents show *Approved* on their fields instead of *Please confirm*; on a phone the page viewer stays pinned while you scroll the fields; a favicon, so the tab isn't blank.
- `EXTRACTOR_VERSION` is now `rules-0.2` (it is stamped on every record).
- New: `demo/` with five fictional sample documents and a client-demo script; `docs/` with the growth plan.
- 12 new tests. Each was also run against the v0.5 source to confirm it fails there, except two that guard against over-correction.

**Not re-measured.** The evaluation dataset was not in the zip, so the accuracy table below was **not re-run** after these extraction changes. It was measured with `rules-0.1`. Run `npm run eval` before quoting any of it.

## What v0.3 changed (from the production-readiness review)
- **Uploads are saved first and read in the background.** The upload call returns at once (HTTP 202, state "processing"); the screen refreshes itself until the document is read. A crash or restart cannot lose a received document: on start-up every document still "processing" is read again (up to 3 attempts, then failed with a clear message), and files stored without a record are rebuilt. SIGTERM finishes the document being read and exits cleanly.
- **Hostile input:** uploads stream to disk (never held in memory), 25 MB limit enforced while receiving, page-size limit (a 100-inch page is refused in milliseconds), resolution lowered automatically for big pages, upload and write rate limits, at most 6 files received at once.
- **Forged requests:** JSON endpoints require `Content-Type: application/json`; requests from another origin or site are refused.
- **Health check:** `GET /healthz` (no login, nothing sensitive).
- **Errors:** users see plain messages; tool output goes to the log only.
- **Export fix:** the approval snapshot keeps each field's type, so totals and weights export as numbers.
- **Classification:** cargo manifests, delivery orders, air waybills and certificates are named as "not supported yet" instead of being read as bills of lading; a file holding several kinds of document is flagged.
- **Speed:** lists and totals come from an in-memory index (3,000 documents: 13 ms, was 650 ms), with paging.
- **Audit log** is hash-chained: editing or removing a line is detected.

Settings (environment variables, all optional):
- `PORT` (default 8080), `DATA_DIR` (default `data/store`)
- `PREP_DISABLE=1` turns photo preparation off; `PREP_LONG_SIDE` (default 3000, between 3000 and 4200 is used) sets the working size in pixels. Lower is faster and less accurate.
- `READ_CONCURRENCY` (default 1: documents read at once), `UPLOADS_PER_MINUTE` (30), `WRITES_PER_MINUTE` (240)
- `TRUST_PROXY=1` when behind a reverse proxy (uses X-Forwarded-For and X-Forwarded-Proto)
- `HOST` (default 127.0.0.1). Any other host is refused until at least one user exists (see Accounts).
- `ADMIN_EMAIL`, `ADMIN_PASSWORD`: for hosts with no terminal (Render). The Docker entry point runs `scripts/bootstrap-admin.js`, which creates that admin **only when there are no users at all**; once any user exists both are ignored. Remove `ADMIN_PASSWORD` from the host after the first sign-in.
- Uploaded documents and users live in `DATA_DIR`; never commit it. (`DEMO_PASSWORD` from v0.2/v0.3 is gone: accounts replace it.)

## Accounts (v0.4)
With **no users** the server runs in open demo mode: it acts as a local admin and listens on this machine only.
Create users on the machine that holds the data (passwords are typed at a hidden prompt, never on the command line):

    node scripts/users.js add you@example.com approver      # roles: reviewer, approver, admin
    node scripts/users.js list
    node scripts/users.js reset-password you@example.com    # also signs them out everywhere
    node scripts/users.js disable you@example.com

Once any user exists, everything except the page itself and `/healthz` needs a session.
- **reviewer:** upload, read, correct values (cannot keep a value that fails a check, accept a flagged value, approve or export).
- **approver:** everything a reviewer can, plus accept flagged values with a written reason, approve, export CSV.
- **admin:** approver, plus the permissions reserved for deletion and user management.
- Passwords: at least 10 characters, stored as salted scrypt hashes. Sessions are random tokens in memory (everyone signs in again after a restart), `HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS, idle limit 8 h, absolute limit 24 h.
- Five failed sign-ins for one email, or ten from one address, within 15 minutes block further attempts. Successful sign-ins are never counted.
- Every upload, correction, confirmation and approval is recorded with the person's email.
- This is a simple built-in system for a pilot. A production deployment should use a managed identity provider (the build manual specifies Supabase Auth); the rest of the app only needs `authenticate()` and the permission names.

## What the screen shows
Every extracted field has a status:
- **Verified**: an independent check passed (container check digit, real calendar date, container weights add up to the printed total).
- **Please confirm**: found under a clear label, readable, but nothing can check it independently (names, ports, reference numbers).
- **Needs review / Missing**: failed check, ambiguous, conflicting, low OCR confidence, looks like small print, or required but not found. A person must correct it, or accept it with a written reason.
- **Fast lane** = no field needs review. **Needs attention** = at least one does. A person still approves every document.

Approval freezes a fingerprinted snapshot. Approved documents are locked and are the only ones exported.

## Commands
    npm test                                  # 244 tests (one recovery test is timing-sensitive, see v0.6.0 notes)
    node eval/stress.js demo/stress           # photo stress pack: right / flagged / silent, by kind of damage
    npm run check                             # every file parses (no extra packages) (the server test needs poppler + tesseract)
    npm run catalog                           # rebuild data/catalog.csv (dataset in ./dataset, not in git)
    npm run eval -- --kind timokerr --split dev
    npm run eval -- --kind invoice --split dev --limit 70
Useful flags: `--show-errors` (every wrong field), `--show-flagged` (correct values that were still flagged, with the reason),
`--show-conf` (OCR confidence of text fields). The `heldout` split is locked behind `--confirm-heldout`.
Look at it only at checkpoints and never tune against it.

## Measured accuracy (public test data, field by field)
**These numbers were measured with `rules-0.1` (v0.5), before the v0.5.1 extraction changes, and have not been re-run.**
"Silent error" = a wrong value that was not flagged for a person. It is the number that matters most.

| Set | Fields | Correct | Correct and not flagged | Silent errors |
|---|---|---|---|---|
| Bills of lading, dev (6 docs, tuned on) | 110 | 91.8% | 69.1% (77.3% if the made-up container numbers are not counted as flags) | 0 |
| Bills of lading, heldout (3 docs) | 55 | 78.2% | 52.7% (60.0% likewise) | 0 |
| Invoices, dev (70) | 210 | 91.0% | 64.8% | 0 |
| Invoices, heldout (58) | 174 | 94.8% | 66.1% | 0 |

How to read these:
- The heldout bills of lading were first scored at 65.5% correct with 4 silent errors. Two silent-error causes were fixed and a lot of label handling was added from the dev errors. The set has been looked at three times and is **no longer an independent test**. Treat 78.2% as optimistic. Only the client's own documents give a real number.
- Only 9 labeled bills of lading exist (14 layouts, 3 heldout), so these figures have wide error bars.
- "Correct and not flagged" is lower because the sample container numbers are made up and fail the check digit (the check digit code matches published examples: CSQU3054383, ECMU4657496, MSKU3881107, TEXU3070079), invoice totals are always reviewed, and OCR-damaged or order-matched values are always reviewed.
- Names are scored as correct when the reading starts with the expected name (a printed legal suffix such as "A/S" is accepted).

## Operations (v0.5)
**Backup and restore.** Back up regularly, and try a restore now and then (a backup nobody has restored is a hope).

    node scripts/backup.js backup                       # writes backup-<time>.tar.gz and a .sha256 beside it
    node scripts/backup.js verify backup-....tar.gz     # every file, every approval fingerprint, every history chain
    node scripts/backup.js restore backup-....tar.gz emptyFolder

The archive holds documents and password hashes: keep it private. Restore only goes into an empty folder and only from a backup that passes every check. Then start the server with `DATA_DIR=emptyFolder`.

**Tamper checks.** An approved record carries a fingerprint of what was approved; each document's history is a hash chain. If either no longer matches, the document page shows a warning and the CSV export is **blocked** (HTTP 409) until the record is restored from a backup.

**Deleting.** An admin can `DELETE /api/docs/<id>` with `{"reason": "..."}` (there is no button yet). Everything stored for the document is removed; one line stays in `deleted.jsonl` (id, content hash, who, when, why; no document text). A document being read cannot be deleted.

**Retention.** Stop the server, take a backup, then:

    node scripts/purge.js --older-than 365            # shows what would be deleted
    node scripts/purge.js --older-than 365 --apply    # deletes it for good

**Deploying.** A `Dockerfile`, `.dockerignore`, a `render.yaml` and a GitHub Actions workflow are included but **have never been built or run** (Docker and GitHub were not available during development). For Render, follow [`docs/DEPLOY-RENDER.md`](docs/DEPLOY-RENDER.md). Anywhere else: build the image, mount a persistent volume at `/data`, create the first user with `docker run --rm -it -v <volume>:/data <image> node scripts/users.js add you@example.com admin` (or set `ADMIN_EMAIL` and `ADMIN_PASSWORD` for the first start), and check `/healthz`. Run **one instance only**: documents are files on one disk and the document list and sign-in sessions live in that process's memory.

## Against the build manual (v1.0)
| Area (module) | State |
|---|---|
| Manual upload (07) | Built. WhatsApp (05) and email (06): not built |
| Intake registry, outbox, queue (08) | Partial: the file and its record are saved before reading; background reading with retry limit, crash recovery and clean shutdown; no external queue, one instance |
| Storage (09), file safety (10) | Partial: sha256, immutable originals, real-type check, size/pixel/page-size limits, streaming uploads, password-protected PDFs reported. No malware scan, no object storage, no encryption at rest |
| Classification (11), OCR (12) | Partial: rule-based type (names manifests, delivery orders and air waybills as unsupported; flags mixed files), text layer or tesseract with word boxes. No image cleanup for rotated, skewed or compressed photos |
| Extraction and evidence (13, 14) | Partial: B/L, invoice header and packing-list header fields, containers/seals/packages/weights. Evidence box, raw text, method, confidence kept. No line items |
| Quality (15) | Dev/heldout evaluation with a "silent error" count (`eval/`) |
| Grouping, canonical model, reconciliation (16-18) | Not built. Only container weights vs printed total |
| Validation (19), state machine (20) | Partial: check digit, dates, number formats, required fields. States: processing / in_review / approved / failed |
| Review workspace (22) | Built: split view, evidence highlight, corrections with history, stale-edit rejection, permission-aware controls. Exercised in headless Chromium at 1280 px and 390 px (upload, review, correct, approve, CSV, sign-in); not yet tried on a real phone or in Safari |
| Auth, roles, approval and audit (02, 23) | Built for a pilot: accounts, reviewer/approver/admin, override only by approvers, hash-stamped snapshot, hash-chained history naming the person. Built-in sign-in, not a managed identity provider |
| XML (24-26) | Not built |
| CSV (27, 28) | One fixed template (csv-v1), formula-safe, numbers exported as numbers, UTF-8 BOM, checksum logged per export, blocked if a record fails its fingerprint |
| Missing-info requests, notifications, exceptions queue (29, 30) | Not built (a failed document stays visible with its reason) |
| Backup, recovery, retention (25, 42, 46) | Built: verified backup and restore, deletion with tombstone, retention script. No automatic schedule, no encryption |
| CI/CD, deployment (26, 45) | Dockerfile and CI file written, never run |

## Known limits
- Fields are found by their printed labels. Unfamiliar layouts, and scans of poor quality, leave fields flagged or missing. Measured accuracy is above, not a promise.
- Carrier names that appear only as a logo (no label or signature line) are not found. A notify party that says only "same as consignee" is not resolved.
- Weights and package counts matched to a container by order, or whose digits were repaired, are always flagged.
- Invoice totals are always sent for review: nothing adds up the line items yet.
- A weight or count written with a space ("12 500") or as "24.200" is flagged, never guessed.
- The sample containers in the public test dataset are made up and fail the check digit. Real container numbers should pass.
- Only the first 8 pages of a PDF are read.
- Photos that are rotated, skewed, dim or heavily compressed (typical of WhatsApp) often extract nothing, and one 4-degree skew produced a wrong value in testing. Image cleanup is not built. Ask for PDFs, or photos taken flat and sent as files.
- A file holding several documents is flagged, not split.
- One instance only; documents live on one disk.
- A photo above about 40 million pixels is refused (a 50 MP phone photo may hit this). Send a PDF or a smaller image.
- A label that heads a table column is flagged when it would read only the first row. A total printed in the middle of a sentence is not found.
- When a row shows two weights (for example net and gross) and no column heading settles which is which, the value is flagged, never guessed.
- Invoice totals can never reach the fast lane (always reviewed), so an invoice always needs a person.
- The CSV file name uses the UTC date, which can differ from the local date around midnight in Kampala.
- There is no delete button in the screen; deleting is the admin API call described under Operations.
- Tested in headless Chromium only. Docker and CI are still unbuilt (see Operations).

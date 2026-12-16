# Bill Finder and Audit

A self-hosted app for finding and auditing vendor bills (PDFs).

- **Phase 1 (foundation):** storage, login, PDF upload with duplicate detection, health check, backups.
- **Phase 2 (Airtel ingest and search):** parses Bharti Airtel bills into fields, bulk-imports ZIPs as resumable
  background jobs, searches instantly, shows a PDF beside its fields, and downloads a selection as a ZIP.

- **Phase 3 (Excel audit):** checks every row of an accounts sheet against the bills on file, lists bills the sheet
  does not mention, and produces an Excel report.

- **Phase 4 (other vendors and review queue):** parsers for Pioneer Elabs, Ctrl S Datacenters and the Extreme IX
  statement of accounts; a review queue for files the parsers could not read; vendor management; audits against
  statements.

Not built yet: bank-statement matching, OCR for scanned bills.

```
api/      Express + TypeScript: all business logic (auth, uploads, database, backups)
web/      Next.js 16 (App Router): UI only; proxies /api/* to the API
db/init/  MongoDB first-start script (creates the app's database user)
docker-compose.yml  MongoDB with authentication, bound to 127.0.0.1
.env.example        every setting: ports, paths, passwords
```

## Quick start (Windows, macOS or Linux)

Needs **Node.js 24+** and **Docker** (Docker Desktop, or Docker Engine with the Compose plugin).

```sh
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
# Edit .env: set MONGO_ROOT_PASSWORD, MONGO_APP_PASSWORD and ADMIN_PASSWORD (min 12 chars).
npm run db:up               # start MongoDB and wait until it is healthy
npm install
npm run dev                 # API on API_PORT, web on PORT
```

Open `http://127.0.0.1:3000` (or your `PORT`) and log in with `ADMIN_USERNAME` / `ADMIN_PASSWORD`.

The first `db:up` creates the Mongo root user and the app user from `.env`. The first API start creates the login
user. Changing those passwords in `.env` later has **no effect** on users that already exist; see _Troubleshooting_.

## Scripts (run from the repo root)

| Command                                                 | What it does                                                               |
| ------------------------------------------------------- | -------------------------------------------------------------------------- |
| `npm run db:up` / `npm run db:down`                     | Start / stop MongoDB. Data stays in the `mongo-data` Docker volume.        |
| `npm run dev`                                           | API (auto-reload) and web (hot reload) together.                           |
| `npm run build` then `npm start`                        | Production build and run of both apps.                                     |
| `npm test`                                              | API test suite (uses an in-memory MongoDB; Docker not needed).             |
| `npm run lint` / `npm run typecheck` / `npm run format` | ESLint, `tsc`, Prettier.                                                   |
| `npm run backup`                                        | Dump the database and copy the PDF store into `BACKUP_DIR`.                |
| `npm run restore -- <YYYY-MM-DD> --yes`                 | Restore a backup, then verify every file hash.                             |
| `npm run verify-store [-- <dir>]`                       | Re-hash every stored PDF and compare with the database.                    |
| `npm run reparse [-- --status pending,needs_review]`    | Re-parse stored documents after a parser change (default statuses shown).  |
| `npm run import:folder -w api -- <folder>`              | Import every PDF under a folder (subfolders and ZIPs too); rerunnable.     |
| `npm run report:parse-quality -w api`                   | Per-vendor ok / needs_review / failed counts and non-ok layout groups.     |
| `npm run report:verification-sample -w api [-- <n>]`    | n random ok bills per vendor with their extracted fields, to check by eye. |
| `npm run check:integrity -w api [-- <store dir>]`       | Database and PDF store agree (files, hashes, orphans); exits 1 if not.     |

## Configuration

Everything is in the root `.env`, read by the API, the web app and Docker Compose. Relative paths
(`STORE_DIR`, `BACKUP_DIR`) are resolved from the repo root, so `./data/store` works the same on every OS.
Absolute Windows paths (`D:\bills\store`) also work.

- The API and web servers listen on `127.0.0.1` only. MongoDB's port is published on `127.0.0.1` only.
- The browser talks only to the web server. `/api/*` is proxied to the API, so the session cookie stays same-origin.
  The proxy target and the upload size limit are fixed at `next build` time, so rebuild the web app after changing
  `API_*` or `MAX_UPLOAD_MB`. (`npm run dev` picks them up on restart.)
- `ALLOWED_ORIGINS` (comma-separated, e.g. `https://bills.example.com`) lists the browser origins allowed to call
  the API; other origins get no CORS headers and their state-changing requests are refused. Required in production;
  defaults to `http://localhost:3000,http://127.0.0.1:3000` otherwise.
- `INGEST_CONCURRENCY` (default 4) is how many files the folder import and ZIP jobs process at once;
  `IMPORT_PROGRESS_EVERY` (default 100) how often `import:folder` prints a progress line.
- `MAX_UPLOAD_MB` is used by both apps. Next.js buffers each proxied request, so the upload form sends one file per request.

## Database

MongoDB with the **official Node driver** (not Mongoose). The app needs a handful of explicit indexes and plain
documents, and the driver does that without a schema layer. `setupCollections()` runs on every API start and is
idempotent:

| Collection       | Indexes                                                                                                                                    | Used in Phase 1 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------- |
| `documents`      | `sha256` (unique), `vendorId+docType`, `parseStatus`, `uploadedAt`, `invoiceNo`, `invoiceDate`, `vendorId+invoiceDate`, `total`, `taxable` | yes             |
| `users`          | `username` (unique)                                                                                                                        | yes             |
| `sessions`       | `expiresAt` (TTL: Mongo deletes expired sessions)                                                                                          | yes             |
| `vendors`        | `name` (unique), `aliasKeys` (unique). Fields `hasParser`, `tdsRate` (default 0.02)                                                        | yes             |
| `ingestJobs`     | `status+createdAt`                                                                                                                         | yes             |
| `statementLines` | `vendorId+reference`, `documentId+lineNo`, `vendorId+number`                                                                               | yes             |
| `auditRuns`      | `createdAt`                                                                                                                                | yes             |
| `auditRows`      | `auditRunId`, `documentId`, `auditRunId+rowNo`, `auditRunId+status`, `auditRunId+issues.code`                                              | yes             |
| `columnMappings` | `vendorId`, `name` (unique), `fingerprint+updatedAt`                                                                                       | yes             |

A `documents` record: `sha256`, `filePath` (relative to `STORE_DIR`, e.g. `ab/ab12…ef.pdf`), `originalName`,
`sizeBytes`, `uploadedAt`, `vendorId` (null), `docType` (null), `parseStatus` (`pending`). A JSON-schema validator
on the collection rejects malformed records.

**Money:** later phases store every amount as an **integer number of paise** (₹1 = 100 paise), never as a float,
so totals and audit comparisons are exact. Convert to rupees only for display.

## API

All errors share one shape: `{ "error": { "code": "...", "message": "..." } }`.

| Route                                                                     | Auth | Notes                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                                         | no   | `200 {status:"ok", api:"up", db:"up"}`, or `503` when MongoDB is unreachable                                                                                                                                                                                                                                               |
| `POST /api/auth/login`                                                    | no   | JSON `{username, password}`. Sets an httpOnly, SameSite=Lax `sid` cookie (Secure in production)                                                                                                                                                                                                                            |
| `GET /api/auth/me`                                                        | yes  | `{username, expiresAt}`                                                                                                                                                                                                                                                                                                    |
| `POST /api/auth/logout`                                                   | yes  | Deletes the session                                                                                                                                                                                                                                                                                                        |
| `POST /api/documents/upload`                                              | yes  | multipart, one or more parts named `files`. Returns `{results:[{name, status, id \| error}]}`, one per file, in order                                                                                                                                                                                                      |
| `GET /api/documents/:id/file`                                             | yes  | Streams the PDF                                                                                                                                                                                                                                                                                                            |
| `GET /api/documents`                                                      | yes  | Search. `q` (bill number, file name or bank reference; partial, any case, matched literally), `vendorId`, `docType`, `parseStatus`, `dateFrom`/`dateTo` (`YYYY-MM-DD`), `minTotal`/`maxTotal` (rupees, e.g. `2538.18`), `sort`, `order`, `page`, `pageSize` (50, max 200). Returns `{items, total, page, pageSize, pages}` |
| `GET /api/documents/:id`                                                  | yes  | All extracted fields, warnings and reasons (without the raw text)                                                                                                                                                                                                                                                          |
| `POST /api/documents/download`                                            | yes  | `{ids}` or `{filter}` (same filters as search). `plan: true` returns `{total, parts, partSize}`; otherwise streams part `part` (default 1) as a ZIP of the originals. Also accepts a form post with a JSON `payload` field                                                                                                 |
| `POST /api/documents/reparse`                                             | yes  | `{filter?}`; default `parseStatus` is pending + needs_review. Starts a background job: `{jobId, total}`                                                                                                                                                                                                                    |
| `GET /api/ingest-jobs`, `GET /api/ingest-jobs/:id`                        | yes  | The 10 latest jobs (summary), or one job with its per-file results                                                                                                                                                                                                                                                         |
| `GET /api/vendors`                                                        | yes  | Vendor list (`name`, `hasParser`, `tdsRate`)                                                                                                                                                                                                                                                                               |
| `POST /api/audits/preview`                                                | yes  | multipart `file` (.xlsx) and optional `sheet`. Returns sheets, header row, headers, fields (required marked), proposed mapping, fingerprint, the saved mapping for that fingerprint, and the first 10 rows. Stores nothing                                                                                                 |
| `POST /api/audits`                                                        | yes  | multipart `file`, `sheet`, and `mappingId` or `mapping` (JSON `{columns, fixedVendorId?}`). Stores the Excel by hash and starts the audit: `202 {id}`                                                                                                                                                                      |
| `GET /api/audits`, `GET /api/audits/:id`                                  | yes  | The 50 latest runs; one run with progress, counts per status, skipped rows                                                                                                                                                                                                                                                 |
| `GET /api/audits/:id/rows`                                                | yes  | `status`, `issue`, `q` (invoice number, partial), `page`, `pageSize`. Without `status`, extras are left out (`status=extra_on_file` lists them)                                                                                                                                                                            |
| `GET /api/audits/:id/report`                                              | yes  | The Excel report                                                                                                                                                                                                                                                                                                           |
| `GET /api/mappings`, `POST /api/mappings`                                 | yes  | List (optionally `?fingerprint=`); save `{name, fingerprint, columns, fixedVendorId?}`. The same name updates that mapping                                                                                                                                                                                                 |
| `GET /api/review`                                                         | yes  | Documents with `parseStatus` needs_review or failed. `reason` (unknown_vendor, validation_failed, no_text, unreadable, other), `vendorId`, `page`. Returns `counts` per reason                                                                                                                                             |
| `POST /api/review/:id/approve`                                            | yes  | `{fields: {vendorId, docType, invoiceNo, invoiceDate, dueDate?, taxable?, cgst?, sgst?, igst?, total}, approveAnyway?, note?}` (amounts in rupees). 409 `needs_confirmation` when taxable + taxes ≠ total; then send `approveAnyway: true` with a note                                                                     |
| `POST /api/review/:id/reparse`                                            | yes  | Runs the parsers again on one file; recorded in its history                                                                                                                                                                                                                                                                |
| `POST /api/review/assign-vendor`                                          | yes  | `{ids: [...], vendorId}` sets the vendor of several documents                                                                                                                                                                                                                                                              |
| `POST /api/vendors`, `PATCH /api/vendors/:id`                             | yes  | Create `{name, aliases?, gstin?, tdsRate?}`; change `{tdsRate?, gstin?}` (`hasParser` and `matchSource` are set by the app)                                                                                                                                                                                                |
| `POST /api/vendors/:id/aliases`, `DELETE /api/vendors/:id/aliases?alias=` | yes  | Add or remove an alias; an alias belongs to one vendor only                                                                                                                                                                                                                                                                |

- **Sessions**: a random 256-bit token in the cookie. Only its SHA-256 is stored. Sessions expire after `SESSION_TTL_HOURS`.
- **Login protection**: 30 attempts per 15 min per IP. After `LOGIN_MAX_FAILURES` wrong passwords the account is
  locked for `LOGIN_LOCKOUT_MINUTES` (HTTP 423), even for the right password. Passwords are hashed with argon2id.
- **Uploads**: a file is accepted only if it starts with `%PDF-`; the extension is ignored. Size is capped at
  `MAX_UPLOAD_MB`. The SHA-256 is computed while streaming, and the file is stored at `STORE_DIR/<first 2 hex>/<sha256>.pdf`.
  Same content means `status:"duplicate"` with the existing id, and nothing is stored twice. Client filenames are
  stored as data only, never used in paths. Temp files from failed or aborted uploads are removed.
- **Logging**: one JSON line per request (pino). Cookies, `Authorization` and `Set-Cookie` headers are redacted.
  Bodies are never logged.

## Parsing (Phase 2)

Each uploaded PDF is parsed right away. Each file in a ZIP is parsed during its import job.

- **Text extraction:** [pdf.js](https://github.com/mozilla/pdf.js) (`pdfjs-dist`), in the API only. Mozilla maintains
  it and it is pure JavaScript, so there are no native binaries to install on Windows or Ubuntu. It gives each text
  item's position, so `api/src/pdf-text.ts` rebuilds lines and columns. Label/value pairs like `Sub-Total  2,151.00`
  stay on one line.
- **Parsers:** `api/src/parsers/` has one file per vendor (`airtel.ts`), listed in `parsers/index.ts`. A parser has
  `detect(text)` and `parse(text)`. Adding a vendor means adding one file and one line in the registry. Airtel is
  detected by "Bharti Airtel" or its PAN `AAACB2894G`.
- **Source of truth:** the page-1 totals are mandatory. Page-3 line items are best effort. If they are read but don't
  add up to the subtotal, that is a warning.
- **Result** (`parseStatus`):
  - `ok`
  - `needs_review`: any of these, with a plain-language reason in `parseErrors`:
    - a missing bill number, date, taxable amount, total taxes or total
    - taxable + CGST + SGST + IGST differs from the total by more than 5 paise
    - an unknown vendor (the PDF is still stored)
  - `failed`: no text layer (a scan), or an unreadable PDF
- **Warnings** (`warnings`) don't change the status. Examples: the file name's bill number differs from the bill's,
  or line items don't add up.
- **Not guessed:** a value that isn't on the bill is stored as `null`. For example, `igst` on a CGST+SGST bill is `null`.
- **Stored per document:** all fields, `rawText` (for debugging), `vendorId` (matched case-insensitively against the
  vendor's aliases), `bankRef` (the virtual account from "Bank A/c No", which bank statements quote).
- **Money:** integer paise throughout. Credit notes keep negative values.

After a parser change, run `npm run reparse`, or `POST /api/documents/reparse`.

## ZIP import (Phase 2)

Drop a ZIP on the upload area.

**Before anything is extracted**, the API checks the ZIP's directory. The whole ZIP is rejected with a reason if:

- it has more than `ZIP_MAX_FILES` files
- it would expand to more than `ZIP_MAX_EXPANDED_MB`
- any entry has an absolute path, `..`, or a backslash

Declared sizes are also verified while extracting, so a ZIP that lies about its sizes fails safely.

**During the import:**

- The ZIP is kept under `STORE_DIR/ingest/` until the job finishes, and is then deleted.
- `INGEST_CONCURRENCY` files are processed at a time.
- Each file gets exactly one result, written atomically together with the job's counts: stored, duplicate, rejected
  (with a reason), and for stored files ok, needs_review or failed. Nothing is skipped.
- The upload screen polls `GET /api/ingest-jobs/:id`, shows a progress bar, and when the job ends lists every file
  that isn't `ok`, with its reason.

**After a crash or restart**, the API resumes unfinished jobs on start. A file that was stored just before the crash
is recognised by its hash and job id. It is counted as stored, not duplicate, and is never stored twice.

Downloads stream a ZIP (nothing is built in memory) with the original file names. Clashing names get " (2)",
" (3)"� A selection larger than `DOWNLOAD_MAX_FILES` is offered as "Part 1 of N" buttons.

## Excel audit (Phase 3)

**Audits → choose the .xlsx.** The app then:

1. **Reads the workbook** and picks the first sheet (choose another from the list).
2. **Finds the header row:** the first of the top 20 rows with at least three known column names. Names are compared
   trimmed and case-folded, so `TOTAL PAID ` matches "total paid". A repeated name gets a number, e.g. the second
   `Amount` column is "AMOUNT (column 2)".
3. **Proposes a column for each field** from name synonyms, e.g. `CSIN`, `Invoice No`, `Bill No` or `ID` for the
   invoice number, and the second `Amount` for the bank amount. Required fields: invoice date, invoice number,
   taxable amount, total, and a vendor column or **one vendor for the whole sheet** (for sheets like Extreme IX's
   that have no vendor column). Name the mapping to save it.
4. **Recognises the layout** next time by its fingerprint (the set of column names, in any order) and pre-selects
   the saved mapping. You still confirm it.

The audit then runs in the background, with a progress bar. A 6,085-row sheet takes about 1–2 seconds.

**How values are read**

- **Dates:** the calendar date as written, with no time-zone conversion. Accepted forms: date cells, Excel serial
  numbers, `14-08-2025`, `14/08/25`, `2025-08-14`, `14-Aug-2025`.
- **Amounts:** rounded to the nearest paisa using decimal digits, so CGST `493.6545` becomes 493.65. A blank cell is
  "not provided", never zero. A cell that isn't a number becomes an issue on that row.
- **Vendors:** matched to `vendors.aliases`, ignoring case, spaces, dots and commas, with "Limited" treated as "Ltd".
- **Invoice numbers:** compared trimmed, upper-cased, without spaces.
- **Skipped rows:** blank rows, the totals row (a cell saying "total", no invoice number or date), and rows with
  neither an invoice number nor amounts. They are listed with reasons on the results page and in the report.

**Statuses**, most serious first. A row can have several issues; its status is the most serious one.

| Status                 | Meaning                                                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `unknown_vendor`       | the vendor matches no vendor or alias                                                                                                   |
| `vendor_not_supported` | known vendor, but no parser yet, so the PDF can't be checked. Not an error; shown in grey                                               |
| `missing_pdf`          | no bill on file with that vendor and invoice number                                                                                     |
| `amount_mismatch`      | taxable, CGST, SGST, IGST or total differs from the PDF by more than `AUDIT_AMOUNT_TOLERANCE`; both values and the difference are shown |
| `tax_type_mismatch`    | the sheet has CGST+SGST and the PDF has IGST, or the reverse                                                                            |
| `date_mismatch`        | the invoice date differs by more than `AUDIT_DATE_TOLERANCE_DAYS`, or is blank or unreadable                                            |
| `duplicate`            | the same vendor and invoice number on several rows; each row names the others                                                           |
| `arithmetic_error`     | taxable + taxes ≠ total, or total − TDS ≠ total paid; or a required amount is blank or unreadable                                       |
| `tds_mismatch`         | TDS differs from taxable × the vendor's `tdsRate` by more than `AUDIT_TDS_TOLERANCE` (only when the sheet has TDS)                      |
| `missing_invoice_no`   | amounts but no invoice number                                                                                                           |
| `found`                | no issues                                                                                                                               |

A matched PDF marked `needs_review` adds a warning (`doc_needs_review`) without changing the status.

**Extra on file:** bills on file for the vendors in the sheet, dated between the sheet's earliest and latest invoice
dates, that no row lists (for example a credit note the sheet never recorded).

**Bank columns** (`BANK REFE`, `BANK DATE `, the second `AMOUNT `) are carried into the report but not validated in
this phase.

**The report** (Download report) has three sheets:

- **Summary:** file, sheet, run date, mapping and columns used, tolerances, counts per status, skipped rows.
- **Audit:** every audited row with its original columns and row number, then Status (coloured), Issues in plain
  words, the matched file, and the PDF's amounts. It has a filter row and a frozen header.
- **Extra on file:** the bills on file that no row lists.

The rules are in `api/src/audit-checks.ts`, one function per check, without database access, so each can be tested
alone.

## Other vendors and the review queue (Phase 4)

**Parsers** (`api/src/parsers/`, one file each):

| Vendor                                   | File         | Reads                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bharti Airtel Ltd                        | `airtel.ts`  | invoices and credit notes (Phase 2)                                                                                                                                                                                                                                                                        |
| Pioneer Elabs Limited                    | `pioneer.ts` | 1-page invoices (`WBAUG25028`…): dates like `1-Aug-25`, subtotal, the tax lines between Subtotal and Total (IGST, or CGST + SGST/UTGST; any other line sends the bill to review), total, GSTINs, the description line and its period. The April 2025 layout, with the labels beside the address, works too |
| Ctrl S Datacenters Limited               | `ctrls.ts`   | 1–2 page invoices read as one: line items (description, period, qty, unit price, amount), subtotal, CGST, SGST, total, GSTINs. Line items must add up to the subtotal. Amount in words and signature text are ignored                                                                                      |
| Extreme Infocom Pvt. Ltd. ("Extreme IX") | `extreme.ts` | the yearly Statement of Accounts (`docType: statement`)                                                                                                                                                                                                                                                    |

**Statements.** The document keeps the period, opening balance, invoiced amount, amount paid and balance due. Every
table row goes into `statementLines` (`documentId`, `vendorId`, `lineNo`, `page`, `date`, `type`, `typeText`,
`number`, `reference`, `details`, `amount`, `payment`, `balance`).

- **Types:** `opening`, `invoice`, `payment`, `tax_withheld`, `credit_note`, or `other`. A row of an unexpected type
  is stored as `other` with a warning, never dropped. One such row exists: "Payment Refund", an adjustment of unused
  credits.
- **`number`:** the row's own number (invoice ID, credit note number such as `CNM-0296`, payment number).
- **`reference`:** the invoice it concerns (for tax withheld, the payment number).
- **Credit notes** are negative amounts; refunds are negative payments.
- **Wrapped rows** are rebuilt from text positions. A wrapped cell is centred on its row's date line, so each row
  takes as many lines above that line as below it.
- **Checks:** every row's balance must equal the previous balance + amount − payment, and opening + invoiced − paid
  must equal the balance due. Any failure sets `needs_review` and names the row.

**Review queue** (Review in the menu):

- **What's listed:** every file that is `needs_review` or `failed`, filterable by reason and vendor, with a count per
  reason.
- **Detail view:** the PDF beside editable fields, with the errors and warnings and the first 15 lines of extracted
  text.
- **Save and approve:** sets `parseStatus: ok` and `manuallyVerified: true`. If taxable + taxes ≠ total (beyond
  `AUDIT_AMOUNT_TOLERANCE`), it asks for **Approve anyway** with a note. A scan with no text layer is approved by
  typing the fields.
- **Other actions:** **Re-run parser**, **Assign vendor** (also for several ticked files at once), and **Skip**.
- **History:** every change is kept in `documents.edits[]` (time, action, values before and after, note), so the
  originally parsed values are never lost. `rawText` is never overwritten.

**Vendors** (Vendors in the menu):

- **Add a vendor:** name, other spellings, GSTIN, TDS %. A vendor added here has no parser, so its bills go to the
  review queue.
- **Edit:** add or remove aliases, and change the TDS rate or GSTIN.
- **Read-only:** `hasParser` and `matchSource` (`document`: checked against bills; `statement`: Extreme IX, checked
  against statement lines) are set by the app.
- **Seeding:** the app seeds one vendor per parser on start. Seeded aliases are added once, so an alias you remove
  stays removed.

**Audit changes**

- **Required columns:** invoice number, invoice date, total, and a vendor (column or fixed). Taxable and taxes are
  checked only when mapped.
- **Statement vendors:** rows are matched by invoice ID to `invoice` lines of the newest statement on file. Total and
  date are compared; "Matched file" is the statement. Statement invoices and credit notes in the sheet's dates that
  no row lists are extras. For the Extreme sheet, map its `Amount` (which includes GST) to **Invoice total**.
- **Vendors on file but not in the sheet:** vendors with bills (or statement invoices) dated in the sheet's range but
  no row in it, with the number of bills and their total. Shown on the results page, in the report's Summary, and on
  a new `Vendors not in sheet` sheet. Their bills are not listed as extras.

**After upgrading:** run `npm run reparse` once. It parses `pending` and `needs_review` files again, so Pioneer and
Ctrl S bills that were stored as "unknown vendor" are picked up, and it reports how many changed status.

## Full import and hardening (Phase 5)

**Folder import.** `npm run import:folder -w api -- "<folder>"` walks the folder and its subfolders and imports
every PDF through the same steps as a web upload (stream to a temp file while hashing, store by SHA-256, parse).
PDFs inside ZIPs are imported too, and ZIPs inside ZIPs one level deep, each within the ZIP upload limits. A rerun
skips files already stored and parses any left `pending` by an interrupted run, so you can import one vendor folder
at a time or the whole set, in any order. Nothing is skipped silently: non-PDF files are listed as _ignored_,
unreadable ones as _rejected_ with the reason, and every document that is not `ok` is listed with its reasons. The
summary is printed and saved as `reports/import-<time>.txt` and `.json`.

**Reports.** `report:parse-quality` writes `reports/parse-quality.csv` (per vendor: counts per status, ok %, most
common reasons) and `reports/layout-groups.csv`: the non-ok documents grouped by layout signature (a hash of the
first lines of page 1 with all numbers removed), biggest group first, with an example file, so one new template
shows up as one line. `report:verification-sample [n]` picks n random `ok` bills per vendor (default 30) and writes
their extracted fields (no raw text) to `reports/verification-sample.csv` for checking against the PDFs.

**Integrity.** `check:integrity` verifies that every document's file exists with its SHA-256, every file in the
store (other than temp and in-flight folders) has a record (audit workbooks count as known files), no hash is
recorded twice, and every statement row points to an existing document. It prints counts and problems and exits 1
when there is any.

`reports/` and `docs/audit-findings.md` hold confidential data and are ignored by git (as are `data/`, `backups/`,
test fixtures, `*.pdf` and `*.xlsx`).

**Security.** See [docs/security-review.md](docs/security-review.md): security headers on both apps (CSP that
still lets the PDF viewer work), an origin check on every state-changing request plus `ALLOWED_ORIGINS` for CORS,
request logs without query strings, and the dependency audit with its accepted risks.

**Parser changes.** Pioneer's Tally "Tax Invoice" layout, Ctrl S invoices without quantity/unit-price columns, Ctrl S
one-time charges, and Ctrl S customer-portal invoices (taxes printed to 3 decimals) are now read. Each has a test
with synthetic text in `api/test/parser-regressions.test.ts`. Run `npm run reparse` after updating to re-read
existing `needs_review` documents.

## Upgrading from Phase 1

- **Database user (Docker Compose installs only):** the app now updates the `documents` validator on start, so its
  database user needs `dbAdmin` on its own database. New installs get it from `db/init/`. For a database created in
  Phase 1, run this once:
  ```sh
  docker compose exec mongo mongosh -u <MONGO_ROOT_USER> -p --authenticationDatabase admin <MONGO_DB> --eval "db.grantRolesToUser('<MONGO_APP_USER>', [{role: 'dbAdmin', db: '<MONGO_DB>'}])"
  ```
- **Existing documents** are still `pending`. Run `npm run reparse` once to parse them.
- **Phase 3 settings** (all have defaults): `AUDIT_MAX_UPLOAD_MB`, `AUDIT_MAX_EXPANDED_MB`, `AUDIT_MAX_ROWS`,
  `AUDIT_AMOUNT_TOLERANCE`, `AUDIT_TDS_TOLERANCE`, `AUDIT_DATE_TOLERANCE_DAYS`. On start the app also seeds Pioneer
  Elabs Limited and Extreme IX as vendors without a parser.
- **New settings** in `.env.example` (all have defaults): `MAX_ZIP_UPLOAD_MB`, `ZIP_MAX_FILES`,
  `ZIP_MAX_EXPANDED_MB`, `INGEST_CONCURRENCY`, `DOWNLOAD_MAX_FILES`. Rebuild the web app after changing
  `MAX_ZIP_UPLOAD_MB`.

## Backup and restore

Run these by hand (no scheduler in this phase). They work while MongoDB runs in Docker Compose. The dump runs
inside the container, so you don't need Mongo tools installed.

```sh
npm run backup
```

This writes `BACKUP_DIR/YYYY-MM-DD/` with `mongo.archive.gz` (gzipped `mongodump` of `MONGO_DB`) and `store/` (a copy
of the PDFs) and keeps the newest `BACKUP_KEEP` (30) days. Running it again the same day replaces that day's backup.
A backup is built in `YYYY-MM-DD.partial` and renamed only when complete. PDFs are content-addressed and never
change, so files already in the previous backup are **hard-linked**, not copied. 30 daily copies take little more
space than one. On drives without hard links (FAT/exFAT), files are copied. For real protection, point `BACKUP_DIR`
at a second disk.

**Restore** (stop the app first):

```sh
npm run restore -- 2026-12-13 --yes
```

This replaces every collection in `MONGO_DB` with the dump, copies the PDFs back into `STORE_DIR`, then re-hashes
every file and compares it with its `sha256` in the restored database. It exits non-zero on any missing or
mismatched file.

**Verify a restore end to end (a drill worth doing once):**

1. Upload a few PDFs, then `npm run backup`.
2. Check the backup copy itself: `npm run verify-store -- backups/<date>/store` → `missing 0, mismatched 0`.
3. Stop the app. Simulate total loss: `docker compose down -v` (**deletes the database volume**) and delete `STORE_DIR`.
4. `npm run db:up`, then `npm run restore -- <date> --yes` → `Restore complete. All hashes match.`
5. `npm run dev`, log in with your existing password, and re-upload one of the PDFs: it reports `duplicate`.

## Tests

The sample Airtel bills go in `api/test/fixtures/` (gitignored, never committed). Tests that need them are skipped
when the folder is empty.

`npm test` runs the API tests (Vitest, Supertest, mongodb-memory-server; the first run downloads a mongod binary):

- login, argon2id hash, cookie flags, wrong password and unknown user answered the same way, lockout and unlock
- session protection: no cookie, forged cookie, logout, expired session
- upload: PDF stored content-addressed and served back, duplicate by content, non-PDF rejected, size limit,
  multi-file results in order, aborted upload leaves no temp file, invalid ids
- health up and down; collections, unique index and validator
- backup library: store snapshot with hard links, pruning, hash verification
- Airtel parser: exact values for the five sample bills, credit-note negatives, line items, money and date conversion
- parse outcomes: totals mismatch and missing values give needs_review, unknown vendor gives needs_review, no text
  layer or a damaged PDF gives failed
- ZIP import: per-file results with nothing skipped, resume after a crash without double storing, path traversal,
  file-count and zip-bomb limits
- reparse job; vendor alias matching
- search: partial and exact bill number, file name, bank reference, regex characters, filters, sorting, paging,
  validation, under 1 s over 6,000 documents
- ZIP download: selected files, name collisions, filter and form post, split into parts
- Phase 4 samples (in `api/test/fixtures/pioneer`, `ctrls`, `extreme`; gitignored): Pioneer, Ctrl S and the Extreme
  statement to the exact values, every running balance, a failing row named, a mixed ZIP import, statement lines
  stored, the review queue (history, approve anyway, scans, bulk vendor assign, reparse of earlier unknown files),
  vendor management, and audits against Pioneer PDFs, the statement, and "vendors on file but not in the sheet"
- audit rules: each status alone, several issues on one row, status order, tolerance edges, credit notes
- Excel reading: header row below titles, trailing spaces, duplicate column names, amount rounding, dates in three
  time zones (tests run with `TZ=Asia/Kolkata`)
- audit end to end on the sample bills: the known findings, extras, skipped rows, rows API, report contents,
  mapping proposal and reuse by fingerprint, sheet choice, fixed vendor, upload validation, login, and a 6,085-row
  sheet in under 30 s

## Dependency notes

`npm audit` reports advisories in exceljs's dependencies (unzipper, uuid, archiver/glob). None of them is reachable here:

- The app reads workbooks with `xlsx.load()` (JSZip, in memory). unzipper's "Zip Slip" applies only when extracting
  to disk, which the app never does.
- uuid is only used for `v4()`; the advisory covers v3/v5/v6.
- archiver's `glob()` is never called.

Every uploaded workbook is also size-checked, and its unpacked size is checked, before it is parsed.

## Troubleshooting

- **Forgot the password / want to change it**: delete the user, set `ADMIN_PASSWORD` in `.env`, restart the API.
  `docker compose exec mongo mongosh -u <MONGO_ROOT_USER> -p --authenticationDatabase admin <MONGO_DB> --eval "db.users.deleteMany({})"`
- **Changed Mongo passwords in `.env` after the first `db:up`**: the init script runs only on an empty volume. Either
  change them in mongosh (`db.changeUserPassword(...)`) or, if the data is disposable, `docker compose down -v` and `db:up`.
- **Locked out**: wait `LOGIN_LOCKOUT_MINUTES`, or clear it:
  `... --eval "db.users.updateMany({}, {\$set: {failedLogins: 0, lockedUntil: null}})"`.
- **Port in use**: change `PORT`, `API_PORT` or `MONGO_PORT` in `.env`.

## Production on Ubuntu

The app runs on the Ubuntu laptop as three Docker Compose services (`bills-mongo`, `bills-api`, `bills-web`) behind
Caddy, reachable only from Tailscale devices at `https://bills.harshjha.dev`. All files are in
[`deploy/ubuntu/`](deploy/ubuntu); day-to-day operation (logs, restore, disk full, MongoDB will not start) is in
[docs/runbook.md](docs/runbook.md); the guide for the accounts team is [docs/user-guide.md](docs/user-guide.md).

### Setup (once, on a fresh laptop)

1. Install Docker Engine with the Compose plugin, Tailscale (`tailscale up`), rclone (`rclone config`, a remote
   named `gdrive`), and an HTTPS certificate for the site name (certbot with a DNS challenge; the name points at
   the laptop's Tailscale address, so no router port is opened).
2. `sudo mkdir -p /opt/bills/{storage/pdfs,backups} && sudo chown -R $USER: /opt/bills`, then from the development
   computer run `scripts/deploy-to-ubuntu` once (it sends the code to `/opt/bills/app` and builds the images).
3. Create the secrets, readable only by you (never in git):
   ```
   cd /opt/bills && umask 077
   printf 'MONGO_ROOT_USER=root\nMONGO_ROOT_PASSWORD=%s\nMONGO_DB=bills\nMONGO_APP_USER=bills\nMONGO_APP_PASSWORD=%s\n' \
     "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .db.env
   printf 'ADMIN_USERNAME=accounts\nADMIN_PASSWORD=%s\nLOG_LEVEL=info\n' "$(openssl rand -hex 12)" > .env
   ```
   Give the admin password to the accounts-team person in person; it is only read on the first start.
4. Start: `sudo docker compose --env-file .db.env up -d --wait`. MongoDB has no host port and requires
   authentication; every service has `restart: unless-stopped` and Docker starts on boot.
5. HTTPS and private access: add [`deploy/ubuntu/bills.caddy`](deploy/ubuntu/bills.caddy) to the Caddy server (it
   answers 403 to anyone outside the tailnet). For a second device or the accounts-team person: invite them to the
   tailnet (Tailscale admin console → Users → Invite, or share just this machine: Machines → this laptop → Share),
   they install Tailscale and sign in, then open the site.
6. Backups: `cd /opt/bills/app/deploy/ubuntu && sudo DISK_UUID=<uuid from sudo blkid> ./install-backups.sh`, then
   check `/opt/bills/backup.env` (offsite target `BACKUP_OFFSITE=gdrive:bills-backups`). Run
   `sudo systemctl start bills-backup.service` and `sudo /opt/bills/deploy/restore-drill.sh` once to prove both work.
7. Move existing data from a development computer: `UBUNTU_HOST=user@host SSH_KEY=~/.ssh/key scripts/migrate-to-ubuntu`.
   It backs up the server's database first, copies the database and PDF store, restores them (keeping the server's
   own login), and is complete only when it prints `MIGRATION VERIFIED` (integrity passes on the server and the
   document count and every SHA-256 match the local copy).

### Run

`sudo docker compose --env-file .db.env ps | up -d --wait | down` in `/opt/bills`. See the runbook for logs.

### Update and roll back

From the development computer, after tests pass: `UBUNTU_HOST=user@host SSH_KEY=~/.ssh/key scripts/deploy-to-ubuntu`.
It keeps the previous code, images and compose files; `scripts/deploy-to-ubuntu --rollback` restores them. Schema
changes are additive (indexes, validator), so a code rollback needs no database restore; if one is ever needed,
follow "Restore" in the runbook.

# Bill Finder and Audit

A self-hosted app for finding and auditing vendor bills (PDFs).

- **Phase 1 (foundation):** storage, login, PDF upload with duplicate detection, health check, backups.
- **Phase 2 (Airtel ingest and search):** parses Bharti Airtel bills into fields, bulk-imports ZIPs as resumable
  background jobs, searches instantly, shows a PDF beside its fields, and downloads a selection as a ZIP.

- **Phase 3 (Excel audit):** checks every row of an accounts sheet against the bills on file, lists bills the sheet
  does not mention, and produces an Excel report.

Not built yet: other vendor parsers, the review-queue screen, bank-statement matching.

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

| Command                                                 | What it does                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------- |
| `npm run db:up` / `npm run db:down`                     | Start / stop MongoDB. Data stays in the `mongo-data` Docker volume.       |
| `npm run dev`                                           | API (auto-reload) and web (hot reload) together.                          |
| `npm run build` then `npm start`                        | Production build and run of both apps.                                    |
| `npm test`                                              | API test suite (uses an in-memory MongoDB; Docker not needed).            |
| `npm run lint` / `npm run typecheck` / `npm run format` | ESLint, `tsc`, Prettier.                                                  |
| `npm run backup`                                        | Dump the database and copy the PDF store into `BACKUP_DIR`.               |
| `npm run restore -- <YYYY-MM-DD> --yes`                 | Restore a backup, then verify every file hash.                            |
| `npm run verify-store [-- <dir>]`                       | Re-hash every stored PDF and compare with the database.                   |
| `npm run reparse [-- --status pending,needs_review]`    | Re-parse stored documents after a parser change (default statuses shown). |

## Configuration

Everything is in the root `.env`, read by the API, the web app and Docker Compose. Relative paths
(`STORE_DIR`, `BACKUP_DIR`) are resolved from the repo root, so `./data/store` works the same on every OS.
Absolute Windows paths (`D:\bills\store`) also work.

- The API and web servers listen on `127.0.0.1` only. MongoDB's port is published on `127.0.0.1` only.
- The browser talks only to the web server. `/api/*` is proxied to the API, so the session cookie stays same-origin.
  The proxy target and the upload size limit are fixed at `next build` time, so rebuild the web app after changing
  `API_*` or `MAX_UPLOAD_MB`. (`npm run dev` picks them up on restart.)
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

| Route                                              | Auth | Notes                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                                  | no   | `200 {status:"ok", api:"up", db:"up"}`, or `503` when MongoDB is unreachable                                                                                                                                                                                                                                               |
| `POST /api/auth/login`                             | no   | JSON `{username, password}`. Sets an httpOnly, SameSite=Lax `sid` cookie (Secure in production)                                                                                                                                                                                                                            |
| `GET /api/auth/me`                                 | yes  | `{username, expiresAt}`                                                                                                                                                                                                                                                                                                    |
| `POST /api/auth/logout`                            | yes  | Deletes the session                                                                                                                                                                                                                                                                                                        |
| `POST /api/documents/upload`                       | yes  | multipart, one or more parts named `files`. Returns `{results:[{name, status, id \| error}]}`, one per file, in order                                                                                                                                                                                                      |
| `GET /api/documents/:id/file`                      | yes  | Streams the PDF                                                                                                                                                                                                                                                                                                            |
| `GET /api/documents`                               | yes  | Search. `q` (bill number, file name or bank reference; partial, any case, matched literally), `vendorId`, `docType`, `parseStatus`, `dateFrom`/`dateTo` (`YYYY-MM-DD`), `minTotal`/`maxTotal` (rupees, e.g. `2538.18`), `sort`, `order`, `page`, `pageSize` (50, max 200). Returns `{items, total, page, pageSize, pages}` |
| `GET /api/documents/:id`                           | yes  | All extracted fields, warnings and reasons (without the raw text)                                                                                                                                                                                                                                                          |
| `POST /api/documents/download`                     | yes  | `{ids}` or `{filter}` (same filters as search). `plan: true` returns `{total, parts, partSize}`; otherwise streams part `part` (default 1) as a ZIP of the originals. Also accepts a form post with a JSON `payload` field                                                                                                 |
| `POST /api/documents/reparse`                      | yes  | `{filter?}`; default `parseStatus` is pending + needs_review. Starts a background job: `{jobId, total}`                                                                                                                                                                                                                    |
| `GET /api/ingest-jobs`, `GET /api/ingest-jobs/:id` | yes  | The 10 latest jobs (summary), or one job with its per-file results                                                                                                                                                                                                                                                         |
| `GET /api/vendors`                                 | yes  | Vendor list (`name`, `hasParser`, `tdsRate`)                                                                                                                                                                                                                                                                               |
| `POST /api/audits/preview`                         | yes  | multipart `file` (.xlsx) and optional `sheet`. Returns sheets, header row, headers, fields (required marked), proposed mapping, fingerprint, the saved mapping for that fingerprint, and the first 10 rows. Stores nothing                                                                                                 |
| `POST /api/audits`                                 | yes  | multipart `file`, `sheet`, and `mappingId` or `mapping` (JSON `{columns, fixedVendorId?}`). Stores the Excel by hash and starts the audit: `202 {id}`                                                                                                                                                                      |
| `GET /api/audits`, `GET /api/audits/:id`           | yes  | The 50 latest runs; one run with progress, counts per status, skipped rows                                                                                                                                                                                                                                                 |
| `GET /api/audits/:id/rows`                         | yes  | `status`, `issue`, `q` (invoice number, partial), `page`, `pageSize`. Without `status`, extras are left out (`status=extra_on_file` lists them)                                                                                                                                                                            |
| `GET /api/audits/:id/report`                       | yes  | The Excel report                                                                                                                                                                                                                                                                                                           |
| `GET /api/mappings`, `POST /api/mappings`          | yes  | List (optionally `?fingerprint=`); save `{name, fingerprint, columns, fixedVendorId?}`. The same name updates that mapping                                                                                                                                                                                                 |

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

## Moving to Ubuntu later

The code doesn't change. What changes is how it is run and reached:

1. **Install**: Node.js 24 LTS and Docker Engine with the Compose plugin. Copy the repo and your `.env`. Prefer
   absolute paths, e.g. `STORE_DIR=/var/lib/bills/store` and `BACKUP_DIR=/mnt/backup/bills` (a second disk).
2. **Production mode**: set `NODE_ENV=production` (makes the session cookie `Secure`, so it needs HTTPS; step 4
   provides it), then `npm run build`.
3. **Start on boot**: `restart: unless-stopped` already restarts MongoDB with Docker. Add `systemd` units for the API
   and web (`npm start -w api`, `npm start -w web`) with `Restart=on-failure`, `EnvironmentFile=` pointing at `.env`,
   and a dedicated non-root user that owns `STORE_DIR`. _(Not written yet: Phase 1 task 6 was deferred.)_
4. **Private remote access**: Tailscale (`tailscale serve` gives an HTTPS URL inside your tailnet) or a Cloudflare
   Tunnel with an Access policy. Both connect outbound, so no router port is opened. The servers keep listening on
   127.0.0.1 only.
5. **Nightly backups**: a `systemd` timer (or cron) that runs `npm run backup` from the repo directory, with
   `Persistent=true` so a missed run catches up after the laptop wakes.
6. **Move the data**: on the old machine run `npm run backup`. Copy that backup folder into the new `BACKUP_DIR`, then
   `npm run db:up` and `npm run restore -- <date> --yes`. The restore's hash check proves the move was lossless.
7. **Optional**: run MongoDB natively (apt `mongod`) instead of Docker. Then set `MONGO_URI`, and change
   `mongoTool()` in `api/src/backup.ts` to call the local `mongodump`/`mongorestore`.

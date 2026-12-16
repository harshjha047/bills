# Bill Finder: guide for the accounts team

Bill Finder keeps every vendor bill (PDF) in one place, finds any bill in a second, and checks your
purchase sheet against the bills.

## Before you start

- You need **Tailscale** on your computer, signed in to the account you were invited to. Without it the
  site shows "Forbidden".
- Open **https://bills.harshjha.dev** in Chrome or Edge.
- Your username and password are given to you in person. Never send them by email or chat.

## 1. Log in

The first screen has **Username**, **Password** and **Sign in**. After five wrong passwords in a row the
account is locked for 15 minutes; wait, then try again. You stay logged in for the working day. To leave,
click **Log out** at the top right.

## 2. The menu

Across the top: **Documents** (find and upload bills), **Review** (bills that need a person),
**Audits** (check a sheet), **Vendors** (the vendor list).

## 3. Upload bills

1. Go to **Documents**.
2. In **Upload bills (PDF or ZIP)**, drag the files onto the box ("Drop PDF or ZIP files here, or click to
   choose"), or click it and pick them. You can send many PDFs at once, or one ZIP holding many.
3. Each file gets a result:
   - **stored**: a new bill, saved and read.
   - **duplicate**: this exact file is already saved. Nothing is lost; you can upload freely.
   - **rejected**: not a PDF, too large, or damaged. The reason is shown next to the file.
4. A ZIP runs in the background; a progress line shows how far it has got. You can keep working.

## 4. Find a bill

1. In **Documents**, type in the search box: a full or partial bill number (for example `B0546`), or part
   of the file name.
2. Narrow it down with the filters: vendor, type (invoice, credit note, statement), status, dates, amount.
3. Click a column heading to sort by it. Click a row to see the bill on the right: its details on top, the
   PDF below. **Open PDF** shows it in a new tab.

## 5. Download bills as a ZIP

1. Search or filter for the bills you want.
2. Tick the bills, or **Select all on this page**.
3. Click **Download ZIP**. Very large selections come in parts (Part 1, Part 2 …); download each part.

## 6. What the statuses mean

Each bill has one status:

| Status           | Meaning                                                                                 | What to do                                                                            |
| ---------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **ok**           | The bill was read and its amounts add up.                                               | Nothing.                                                                              |
| **needs review** | Something could not be read or does not add up (the reason is shown).                   | Fix it in **Review** (section 7).                                                     |
| **failed**       | The PDF could not be read at all (damaged, password-protected, or a scan with no text). | Check the PDF; enter its details in **Review**, or get a proper copy from the vendor. |
| **pending**      | Just uploaded and still being read.                                                     | Wait a few seconds.                                                                   |

## 7. Fix a bill in the review queue

1. Go to **Review**. Each bill shows why it is there, for example "Amounts do not add up" or "unknown
   vendor".
2. Click a bill. The PDF opens beside a form with the details that were read.
3. Compare with the PDF and correct the fields (bill number, dates, amounts, vendor). Amounts are in rupees,
   like `2538.18`; dates like `2025-08-14`.
4. Click **Save and approve**. If the bill really is unusual but correct as read (for example a credit note
   whose printed taxes do not add up), click **Approve anyway**.
5. The bill becomes **ok** and appears in searches with your corrections. Every change is recorded.

## 8. Run an audit of a sheet

1. Go to **Audits** and choose **Audit an accounts sheet**. Pick the Excel file (.xlsx).
2. Match the sheet's columns to the fields (bill number, date, taxable, CGST, SGST, total, TDS…). Bill
   Finder suggests a match; check it. Required fields are marked. If the whole sheet is one vendor, choose
   it under **Or one vendor for the whole sheet**.
3. Tick **Save this mapping as** and give it a name to reuse it next month.
4. Click **Start audit**. A 6,000-row sheet takes a few seconds.
5. Read the result. Each sheet row gets one status:

| Result                                            | Meaning                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Found**                                         | The bill is on file and agrees with the sheet.                                      |
| **Amount mismatch**                               | Taxable, CGST, SGST, IGST or total differs from the bill (the difference is shown). |
| **Tax type mismatch**                             | The sheet has CGST + SGST but the bill charges IGST, or the other way round.        |
| **Date mismatch**                                 | The bill date differs.                                                              |
| **TDS mismatch**                                  | TDS is not the vendor's rate on the taxable amount.                                 |
| **Missing PDF**                                   | No bill with this number is on file. Upload it, or check the number in the sheet.   |
| **Duplicate**                                     | The same bill number is on more than one row.                                       |
| **Arithmetic error**                              | The row itself does not add up, or a cell could not be read.                        |
| **Missing invoice no**                            | The row has no bill number.                                                         |
| **Unknown vendor** / **Vendor not supported yet** | The vendor is not in the vendor list, or its bills cannot be read yet.              |
| **Extra on file**                                 | A bill on file that is not in the sheet (shown at the end).                         |

6. Click a row to see the sheet's values beside the bill's, with the PDF. **Download report** gives the
   whole result as an Excel file.

The audit shows differences; it never changes your sheet. Small differences of a few paise are
ignored; anything larger is shown so a person can decide.

## 9. Vendors

**Vendors** lists each vendor with the other names it appears under in sheets (aliases), its GSTIN and its
TDS rate. Add an alias when a sheet spells a vendor differently, so the audit recognises it.

## Getting help

If the site does not open, check Tailscale is connected first. Otherwise contact the administrator with
the time and what you clicked. Never send bill PDFs by personal email or chat.

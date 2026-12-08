# CCE Attendance

Local attendance pilot with student, teacher, and administrator portals. It runs with Node.js 24 or newer and stores data in SQLite. No cloud account or package installation is required.

## Start the pilot

1. Run `node server.mjs` in this directory.
2. Open `http://127.0.0.1:3000`.
3. Open `.cce-data/demo-logins.json` to find the generated passwords for `admin`, `teacher`, and `student`.

The database and demo passwords are local files ignored by Git. Use the demo accounts with sample data for this pilot. The server binds to the loopback address. Browser cookies are scoped by hostname, so use a separate browser profile if you also visit untrusted services on the same loopback hostname.

Set `CCE_HOLIDAYS` before starting the server to show official holidays on student calendars. Use a comma-separated list of dates in `YYYY-MM-DD` format.

## Try an attendance session

1. Sign in as `admin`. Schedule the seeded Data Structures assignment for a date and period. To try another roster, upload an Excel `.xlsx` or CSV file whose first row has `roll_number` and `name` headers. Format roll numbers as text in Excel to keep leading zeros.
2. Sign in as `teacher`. Open the scheduled session and enter attendance manually, or use a photo of the register printed from that session. Review the scan and edit any mark before publishing. A draft does not affect student totals.
3. Sign in as `student`. Check the overall and subject counts, and look for missed or pending periods. The seeded student is roll number `001`.
4. To correct a published mark, return to the teacher portal, change the mark, and publish the correction with a reason.
5. Students can request a correction from a missed class. The teacher or administrator can resolve the request after checking the register. Administrators can also approve an excused absence for a date range. Covered absences appear in the student’s excused list and are excluded from the percentage.

The local photo scanner expects the app's printed register layout with the original row order and supports up to 42 students per session. Choose the four page corners clockwise from the top left. A teacher can correct any suggested mark and save flagged rows in a draft for later review. Use manual entry with larger rosters, unreadable photos, or other register layouts.

## Run the API tests

```powershell
node --test
```

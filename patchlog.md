\# Patch Log



\## 2025-09-21 — OPEN/FINISH polling + timestamps

ID: #P-OPEN-FINISH-001



\- Adds OPEN-lobby polling so late joiners appear in `qualifying`

\- Emits race header on START (ensures type:'race')

\- Adds FINISH watcher that writes results once all finishTime > 0

\- Appends `ingested\_at` ISO timestamp to all writes



Touched:

\- discord\_race\_bot.js (3 inserts + 3 micro-patches)

\- Google Sheet: add `ingested\_at` column to: races, qualifying, race\_results



Verification:

\- Browser GETs: …/exec?route=races | qualifying | results return JSON

\- Logs show transitions: \[OPEN], \[OPEN→STARTED], \[FINISH]

## 2025-09-21 — Simplify to single poll loop; OPEN qualifying upserts
ID: #P-SINGLE-LOOP-001

- Remove duplicate OPEN/FINISH tracker block (raceTrackers)
- While lobby is OPEN, upsert qualifying each tick (no “first blob” problem)
- Keep results write once FINISHED is complete



# Blank family tree

Self-hosted family tree: people, documents, photos, records and home movies, with a login,
full edit history, live updates, and a private API that the research process posts findings into.

## How it runs

On the server (Ubuntu 24.04) everything lives in `/opt/blank-family-tree`:

- `repo/`: this repository, pulled with a read-only deploy key.
- `.env`: settings and secrets (see `.env.example`). Never committed.
- `data/`: the database (`tree.db`) and stored files (`files/`).
- `backups/`: nightly database copies, 14 days kept.

`deploy/docker-compose.yml` runs the **app** (built from this repo) and **Caddy** (HTTPS with automatic
certificates for `SITE_DOMAIN` and `www.`). A systemd timer runs `deploy/update.sh` every 5 minutes:
when `main` has changed it rebuilds and restarts the app, so pushing to `main` is the whole release process.

## Research API

All calls take `Authorization: Bearer $API_TOKEN`.

| Call | What it does |
|---|---|
| `GET /api/people`, `GET /api/docs` | all records with versions |
| `PUT /api/{people,docs}/{id}` | create or replace a record |
| `PATCH /api/{people,docs}/{id}?ifVersion=N` | merge fields (409 on a version conflict) |
| `DELETE /api/{people,docs}/{id}` | delete (kept in history) |
| `POST /api/batch` `{ops:[{coll,id,op:"set"/"merge"/"delete",data,ifVersion}]}` | up to 500 writes in one transaction |
| `POST /api/files` (multipart `file`, optional `id`) | store a file, returns `{id,url}`; identical files are deduplicated |
| `GET /api/history/{coll}/{id}` | last 50 changes to a record |

Record fields match the original artifact (`people`: given, surname, sex, bDate, bPlace, dDate, dPlace,
fatherId, motherId, spouseIds, exSpouseIds, partnerIds, notes, sources, story, photo, photoPos;
`docs`: title, type, date, place, url, img, repo, summary, people, files[{id,name}]).
Files are served at `/_blob/{id}`.

## Automatic research

Research runs as a Claude scheduled task ("Family tree research") in its own cloud environment ("Family research").
It works through a queue kept here (`lib/research.js`), following `research/PLAYBOOK.md` (served to it at `/api/research/playbook`).

- **What gets queued:** a person added or a fact changed by someone in the app, including approved suggestions (`verify`);
  "Research … now" on a person's page (`manual`); the weekly pass on the thinnest branches (`branch`, default Sunday, 5 people);
  and, once, everyone not yet rated, 12 at a time (`rate`). Living relatives aren't queued.
- **Starting:** when tasks wait, the server calls the scheduled task's API trigger (saved encrypted at **/manage → Research**),
  two minutes after the last change and at most every 20 minutes. The scheduled task also runs daily as a backstop.
- **Signing in:** a research key (`rk_…`) made at /manage → Research, stored only as a hash. The cloud environment adds it to every
  request to the site as the `X-Research-Key` header (a network secret), so it never appears in a chat or a log. Revoke it there too.
- **What the key can do:** read everything; add and change people and documents; upload files; claim and close research tasks.
  Not: delete, approve suggestions, manage accounts or settings. Its writes are vetted: every changed fact needs a confidence
  level and at least one source; a better-rated fact can't be replaced by a weaker one; living people get names and family links only.
- **Confidence:** people have `facts` by group (`name`, `birth`, `death`, `parents`, `spouses`), each
  `{level: confirmed|high|medium|low|conflict, sources:[{title,url}], note, checked, by}`. When someone edits a rated fact
  it is marked `stale` and queued to be checked again. The tree shows a badge on each fact, "How sure are we?" on each person,
  what research found on the research panel, and a confidence summary on Insights.

- **Seeing it work:** a pill at the top of the tree shows "Researching … now", how many are waiting and when the next run is; it opens
  a feed of what each task found and how the facts were rated (`GET /api/research/status`). After each run (10 quiet minutes) admins
  get an email summary; turn it off at /manage → Research.

| Call (research key) | What it does |
|---|---|
| `POST /api/research/next` | claim the next task, with the people, their close family and documents (204 when empty) |
| `POST /api/research/tasks/{id}/done` `{summary, changed, leads, sources}` | close it; the summary shows on the person's page |
| `POST /api/research/tasks/{id}/fail` `{summary}` | give it back (failed after 3 tries) |
| `GET /api/research/thin?limit=` | the thinnest branches and what each is missing |

## People, sign-in and roles

Admins manage everyone at **/manage** (People, Suggestions, Audit log). Each person manages their own sign-in at **/account**.

- **Inviting:** Invite someone (name, email, role) to get a private setup link. It works once and expires after 7 days. Send it by text or email.
- **Sign-in:** every account needs a **passkey** (Face ID, Touch ID, Windows Hello, phone screen lock), or a **password plus an authenticator app** code.
  On setup each person gets 10 one-time **recovery codes**. Passkeys use `SITE_DOMAIN` as the relying party, so they work on the bare domain and `www.`.
- **Roles:** Viewer (look only), Contributor (suggests changes, which wait at /manage until an editor approves them),
  Editor (changes the tree directly and approves suggestions), Admin (also manages people and access).
- **Lost device:** use a recovery code, or an admin chooses *Reset their sign-in*, which turns off the person's old methods at once and gives a new setup link.
- **Safety rails:** there is always at least one admin; sensitive actions (reset, remove, make admin, change your own sign-in) ask you to confirm with
  your passkey or app code if you haven't in the last 15 minutes; sign-ins are rate limited; all access changes are in the audit log.
- Sessions last up to 90 days, ending after 14 days of no use. The old `API_TOKEN` Bearer token still works and acts as an editor; automatic research uses its own key (above).

## Email

Admins set up outgoing email at **/manage → Email** (SMTP2GO by default: `mail.smtp2go.com`, port 2525 STARTTLS, from
`donotreply@SITE_DOMAIN`). The SMTP password is stored encrypted. The same page lists the DNS records to add (SMTP2GO's three
CNAMEs, plus DMARC and SPF). Once on, the app emails invitations and reset links, notifies the account holder whenever their sign-in
changes, tells editors about new suggestions (one email per suggestion, after 90 seconds of quiet), and tells contributors when
their suggestion is reviewed. People can turn the suggestion emails off on their account page. Nothing receives replies.

## Photos

`public/photo-editor.js` is used for portraits and for document photos and scans: take a photo (live camera on computers, the phone's own
camera on phones), choose one, or drag/paste it; then rotate, straighten, flip, zoom, and crop (free or fixed shapes), and upload the result.

The first admin comes from `ADMIN_EMAIL` / `ADMIN_PASSWORD` when the database has no accounts. Accounts from the first version (password only)
keep their password and are asked to add a passkey or authenticator app at their next sign-in.

## Audit log

Everything people do while signed in is written to a tamper-evident audit log (`lib/ledger.js`), shown to admins at
**/manage → Audit log** with filters by person, kind, text and date.

- **What's recorded:** sign-ins, sign-outs, expired sessions and failed sign-ins; identity checks; passkey, password, app-code and
  recovery-code changes; invites, roles, resets, removals and tree links; every change to a person or document with the fields
  before and after (including approved suggestions and research writes); suggestions and reviews; file uploads, removals and views;
  page visits (once per half hour per sitting); GEDCOM exports, imports and downloads (reported by the browser); research tasks taken,
  finished or given back; settings changes; every email sent; and any other request that changes something or is refused.
  Each entry keeps who, when, IP address, device, sitting and role.
- **Why it can't be quietly edited:** each entry holds the SHA-256 hash of the entry before it and its own hash over all its fields,
  sealed with an HMAC keyed from `LEDGER_SECRET` (default: derived from `SESSION_SECRET`), which never touches the database.
  The table refuses UPDATE and DELETE. Every hour the head is written to `data/ledger-anchors.jsonl`, so cutting entries off the end
  shows too. The server checks the whole chain hourly and emails admins if it fails. Restoring a database backup will (correctly)
  show as entries cut off the end.
- **Checking it yourself:** *Download* gives the whole log as JSON lines with the anchors;
  `node scripts/verify-ledger.js file.jsonl` checks the chain anywhere (set `SESSION_SECRET` to check the seals too).
- Changing `SESSION_SECRET` breaks the seals on older entries: set `LEDGER_SECRET` to the old value first if you ever rotate it.
- **Plain English:** the viewer names what a code refers to (a file by the document or person it belongs to, research tasks by the
  people in them, refused requests in words). The stored entries are never rewritten; codes stay under *Technical details*.
  The tree page reports which person someone looks at (after 2.5 s on them), which document page they open and which video they play;
  pictures shown in passing are not counted as views.
- The earlier activity log is carried over once, at the start of the chain, marked as imported.

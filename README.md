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

## People, sign-in and roles

Admins manage everyone at **/manage** (People, Suggestions, Activity). Each person manages their own sign-in at **/account**.

- **Inviting:** Invite someone (name, email, role) to get a private setup link. It works once and expires after 7 days. Send it by text or email.
- **Sign-in:** every account needs a **passkey** (Face ID, Touch ID, Windows Hello, phone screen lock), or a **password plus an authenticator app** code.
  On setup each person gets 10 one-time **recovery codes**. Passkeys use `SITE_DOMAIN` as the relying party, so they work on the bare domain and `www.`.
- **Roles:** Viewer (look only), Contributor (suggests changes, which wait at /manage until an editor approves them),
  Editor (changes the tree directly and approves suggestions), Admin (also manages people and access).
- **Lost device:** use a recovery code, or an admin chooses *Reset their sign-in*, which turns off the person's old methods at once and gives a new setup link.
- **Safety rails:** there is always at least one admin; sensitive actions (reset, remove, make admin, change your own sign-in) ask you to confirm with
  your passkey or app code if you haven't in the last 15 minutes; sign-ins are rate limited; all access changes are in the Activity log.
- Sessions last up to 90 days, ending after 14 days of no use. The research API's Bearer token is unchanged and acts as an editor.

The first admin comes from `ADMIN_EMAIL` / `ADMIN_PASSWORD` when the database has no accounts. Accounts from the first version (password only)
keep their password and are asked to add a passkey or authenticator app at their next sign-in.

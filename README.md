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

## Users

The first admin comes from `ADMIN_EMAIL` / `ADMIN_PASSWORD` on first start.
Admins add people with `POST /api/users` `{email,name,password,role:"admin"|"editor"|"viewer"}`.

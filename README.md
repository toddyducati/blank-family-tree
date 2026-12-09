# Blank family tree

Self-hosted family tree: people, documents, photos, records and home movies, with a login,
full edit history, live updates, and a private API that the research process posts findings into.

## How it runs

- **app**: Node 22 + Express + SQLite. Data lives in `./data` (database `tree.db`, files in `files/`).
- **caddy**: HTTPS with automatic certificates for `SITE_DOMAIN`.
- **watchtower**: checks every 5 minutes for a new image and restarts the app on it.

Every push to `main` builds `ghcr.io/<owner>/blank-family-tree:latest` (GitHub Actions),
so app updates reach the server with no manual step.

## One-time server setup

1. Install Docker with the compose plugin.
2. `docker login ghcr.io` with a GitHub token that has `read:packages` (so Watchtower can pull private images).
3. Copy `docker-compose.yml`, `Caddyfile` and `.env.example` to a folder, rename `.env.example` to `.env` and fill it in.
4. Point `SITE_DOMAIN`'s DNS at the server, open ports 80 and 443.
5. `docker compose up -d`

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

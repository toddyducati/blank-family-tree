#!/usr/bin/env bash
# Nightly: consistent copy of the database plus a list of files; keeps 14 days.
set -euo pipefail
ROOT=/opt/blank-family-tree; B=$ROOT/backups; mkdir -p "$B"
stamp=$(date +%F)
docker compose --env-file $ROOT/.env -f $ROOT/repo/deploy/docker-compose.yml exec -T app node -e "require('better-sqlite3')('/data/tree.db').backup('/data/backup-tmp.db').then(()=>process.exit(0))"
mv $ROOT/data/backup-tmp.db "$B/tree-$stamp.db"
gzip -f "$B/tree-$stamp.db"
find "$B" -name 'tree-*.db.gz' -mtime +14 -delete

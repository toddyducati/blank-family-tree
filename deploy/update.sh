#!/usr/bin/env bash
# Pulls main; if it changed (or the app isn't running), rebuilds and restarts. Run by a systemd timer.
set -euo pipefail
ROOT=/opt/blank-family-tree
cd "$ROOT/repo"
export GIT_SSH_COMMAND="ssh -i $ROOT/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
before=$(git rev-parse HEAD)
git fetch -q origin main
git reset -q --hard origin/main
after=$(git rev-parse HEAD)
cd deploy
running=$(docker compose --env-file "$ROOT/.env" ps -q app 2>/dev/null | head -1)
if [[ "$before" != "$after" || -z "$running" || "${1:-}" == "--force" ]]; then
  echo "$(date -Is) deploying $after"
  APP_VERSION=$after docker compose --env-file "$ROOT/.env" build -q app
  APP_VERSION=$after docker compose --env-file "$ROOT/.env" up -d --remove-orphans
  docker image prune -f >/dev/null
fi

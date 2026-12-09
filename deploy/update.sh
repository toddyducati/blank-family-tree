#!/usr/bin/env bash
# Pulls main; rebuilds and restarts when main differs from the last commit that deployed successfully,
# or when the app isn't running. Run by a systemd timer.
# The whole body is in main() so a git pull that rewrites this file mid-run can't change the running script.
set -euo pipefail
main() {
  local ROOT=/opt/blank-family-tree
  local STATE="$ROOT/deployed-commit"
  cd "$ROOT/repo"
  export GIT_SSH_COMMAND="ssh -i $ROOT/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
  git fetch -q origin main
  git reset -q --hard origin/main
  local after deployed running
  after=$(git rev-parse HEAD)
  deployed=$(cat "$STATE" 2>/dev/null || true)
  cd deploy
  running=$(docker compose --env-file "$ROOT/.env" ps -q app 2>/dev/null | head -1)
  if [[ "$deployed" != "$after" || -z "$running" || "${1:-}" == "--force" ]]; then
    echo "$(date -Is) deploying $after (last deployed: ${deployed:-none})"
    APP_VERSION=$after docker compose --env-file "$ROOT/.env" build -q app
    APP_VERSION=$after docker compose --env-file "$ROOT/.env" up -d --remove-orphans
    echo "$after" > "$STATE"
    docker image prune -f >/dev/null
  fi
}
main "$@"
exit

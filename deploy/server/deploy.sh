#!/usr/bin/env bash
# Deploys one image tag to this server and rolls back automatically if it does not become healthy.
#   sudo /opt/rqa/deploy.sh <image-tag> [git-ref]        e.g.  sudo /opt/rqa/deploy.sh sha-1a2b3c4d5e6f
set -euo pipefail
export PATH="$PATH:/snap/bin"
umask 077

TAG="${1:?usage: deploy.sh <image-tag, e.g. sha-1a2b3c4d5e6f> [git-ref]}"
REF="${2:-main}"
APP_DIR="${APP_DIR:-/opt/rqa}"
# shellcheck disable=SC1091
source "${RQA_CONFIG:-/etc/rqa/config}"   # REGION PREFIX IMAGE ENVIRONMENT REPO_RAW (written at first boot)

cd "$APP_DIR"
log() { echo "[$(date -u +%FT%TZ)] $*"; }

# 0. Always run the deploy script that belongs to the version being deployed (updates itself once, then re-runs)
if [ -z "${RQA_SELF_UPDATED:-}" ]; then
  SELF="$(readlink -f "$0")"
  if curl -fsSL "$REPO_RAW/$REF/deploy/server/deploy.sh" -o "$SELF.new" 2>/dev/null && ! cmp -s "$SELF.new" "$SELF"; then
    log "deploy script updated, restarting with the new version"
    chmod 700 "$SELF.new"
    mv "$SELF.new" "$SELF"
    RQA_SELF_UPDATED=1 exec "$SELF" "$@"
  fi
  rm -f "$SELF.new"
fi

# 1. Deployment files for exactly this git ref
log "fetching deployment files (ref: $REF)"
for f in docker-compose.yml Caddyfile; do
  curl -fsSL "$REPO_RAW/$REF/deploy/server/$f" -o "$f.new"
  mv "$f.new" "$f"
done
# Backup tooling (optional: older versions that predate it can still be deployed or rolled back to)
for f in backup.sh restore.sh rqa-backup.service rqa-backup.timer watchdog.sh rqa-watchdog.service rqa-watchdog.timer; do
  if curl -fsSL "$REPO_RAW/$REF/deploy/server/$f" -o "$f.new" 2>/dev/null; then mv "$f.new" "$f"; else rm -f "$f.new"; log "note: $f is not part of $REF"; fi
done
if [ -f backup.sh ] && [ -f rqa-backup.timer ]; then
  chmod 700 backup.sh restore.sh 2>/dev/null || true
  install -m 644 rqa-backup.service rqa-backup.timer /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable --now rqa-backup.timer > /dev/null 2>&1 || log "WARNING: could not enable the nightly backup timer"
fi
if [ -f watchdog.sh ] && [ -f rqa-watchdog.timer ]; then
  chmod 700 watchdog.sh
  install -m 644 rqa-watchdog.service rqa-watchdog.timer /etc/systemd/system/
  systemctl daemon-reload
  systemctl enable --now rqa-watchdog.timer > /dev/null 2>&1 || log "WARNING: could not enable the health watchdog timer"
fi

# 2. Settings and secrets from SSM Parameter Store -> .env (readable by root only)
log "reading settings from SSM Parameter Store ($PREFIX)"
OLD_ENV_SUM="$( [ -f .env ] && sha256sum .env | cut -d' ' -f1 || echo none )"
aws ssm get-parameters-by-path --region "$REGION" --path "$PREFIX" --recursive --with-decryption --output json \
  | jq -r '.Parameters[] | "\(.Name | split("/") | last)=\(.Value)"' > .env.new
[ -s .env.new ] || { log "ERROR: no parameters found under $PREFIX"; exit 1; }
{ cat .env.new; echo "NODE_ENV=production"; echo "TRUST_PROXY=1"; } > .env
rm -f .env.new
NEW_ENV_SUM="$(sha256sum .env | cut -d' ' -f1)"
RECREATE=""
if [ "$OLD_ENV_SUM" != "$NEW_ENV_SUM" ]; then RECREATE="--force-recreate"; log "settings changed: the app will be restarted to load them"; fi

# 3. Get the image
PREV="$(cat current_tag 2>/dev/null || true)"
log "pulling $IMAGE:$TAG"
docker pull "$IMAGE:$TAG" || { log "ERROR: pull failed. If the package is private, make it public or run docker login ghcr.io"; exit 1; }

# 4. Production configuration gate (blocks in production, warns in staging)
log "checking configuration"
if ! docker run --rm --env-file .env "$IMAGE:$TAG" node scripts/check-prod-env.js; then
  if [ "$ENVIRONMENT" = "production" ]; then
    log "ERROR: configuration problems above must be fixed before a production deploy"
    exit 1
  fi
  log "WARNING: configuration problems above (allowed in $ENVIRONMENT)"
fi

# 4b. Safety copy of the live data before replacing the running version (never blocks the deploy)
if [ -x ./backup.sh ]; then ./backup.sh --if-running || log "WARNING: pre-deploy backup did not complete (continuing)"; fi

# 5. Start the new version
export IMAGE TAG
log "starting $TAG (previous: ${PREV:-none})"
docker compose up -d --remove-orphans $RECREATE

# 6. Wait for the container health check; roll back if it never turns healthy
cid="$(docker compose ps -q app)"
status="starting"
for _ in $(seq 1 60); do
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || echo missing)"
  [ "$status" = "healthy" ] && break
  sleep 2
done
if [ "$status" != "healthy" ]; then
  log "ERROR: $TAG is not healthy (status: $status). Last logs:"
  docker compose logs --tail 60 app || true
  if [ -n "$PREV" ] && [ "$PREV" != "$TAG" ]; then
    log "rolling back to $PREV"
    export TAG="$PREV"
    docker compose up -d --remove-orphans
  fi
  exit 1
fi

log "running version:"
docker compose exec -T app node -e "fetch('http://127.0.0.1:3000/version').then(r=>r.json()).then(j=>console.log(JSON.stringify(j)))" || true

# Helper for manual use:  sudo /opt/rqa/dc logs --tail 100 app
cat > dc <<EOS
#!/bin/bash
cd "$APP_DIR" || exit 1
export IMAGE="$IMAGE" TAG="\$(cat current_tag)"
exec docker compose "\$@"
EOS
chmod 700 dc

# 7. Record, tidy up (keep the two newest images), and check HTTPS from outside
echo "$TAG" > current_tag
docker images "$IMAGE" --format '{{.Tag}}' | tail -n +3 | xargs -r -I{} docker rmi "$IMAGE:{}" || true
DOMAIN_NAME="$(grep -E '^DOMAIN=' .env | cut -d= -f2-)"
for _ in $(seq 1 12); do
  if curl -fsS -o /dev/null "https://$DOMAIN_NAME/order"; then log "HTTPS is live: https://$DOMAIN_NAME/order"; exit 0; fi
  sleep 5
done
log "deployed $TAG, but https://$DOMAIN_NAME/order is not answering yet (certificate may still be issuing: check 'docker compose logs caddy')"

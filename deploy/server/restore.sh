#!/usr/bin/env bash
# List, check or restore backups from S3.
#   sudo /opt/rqa/restore.sh --list
#   sudo /opt/rqa/restore.sh --verify latest|<stamp>          download and check, changes nothing
#   sudo /opt/rqa/restore.sh --restore latest|<stamp> --yes   REPLACES the live data with that backup
set -euo pipefail
export PATH="$PATH:/snap/bin"
APP_DIR="${APP_DIR:-/opt/rqa}"
# shellcheck disable=SC1091
source "${RQA_CONFIG:-/etc/rqa/config}"   # REGION IMAGE ...
cd "$APP_DIR"
log() { echo "[$(date -u +%FT%TZ)] restore: $*"; }
usage() { sed -n '2,6p' "$0"; exit 2; }

MODE="${1:-}"; WHICH="${2:-latest}"; CONFIRM="${3:-}"
case "$MODE" in --list|--verify|--restore) ;; *) usage ;; esac
BUCKET="$(grep -E '^BACKUP_BUCKET=' .env 2>/dev/null | cut -d= -f2- || true)"
[ -n "$BUCKET" ] || { log "ERROR: BACKUP_BUCKET is not set"; exit 1; }

list() { aws s3 ls "s3://$BUCKET/backups/" --region "$REGION" | awk '/PRE/ {print $2}' | tr -d '/' | sort; }
if [ "$MODE" = "--list" ]; then list; exit 0; fi

if [ "$WHICH" = "latest" ]; then STAMP="$(list | tail -1)"; else STAMP="$WHICH"; fi
echo "$STAMP" | grep -Eq '^[0-9]{8}T[0-9]{6}Z$' || { log "ERROR: no backup found (got '$STAMP')"; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
log "downloading backup $STAMP"
aws s3 cp "s3://$BUCKET/backups/$STAMP/" "$WORK/" --recursive --region "$REGION" --only-show-errors
[ -f "$WORK/manifest.json" ] || { log "ERROR: backup $STAMP is incomplete (no manifest)"; exit 1; }
( cd "$WORK" && sha256sum -c SHA256SUMS ) || { log "ERROR: checksum mismatch, this backup is damaged"; exit 1; }
gunzip -c "$WORK/restaurant.db.gz" > "$WORK/restaurant.db"
cat "$WORK/manifest.json"

IMG="$IMAGE:$(cat current_tag)"
cat > "$WORK/verify.js" <<'JS'
const fs = require('fs');
const Database = require('/app/node_modules/better-sqlite3');
fs.copyFileSync('/restore/restaurant.db', '/work/r.db');
const db = new Database('/work/r.db', { readonly: true });
const ok = db.pragma('integrity_check', { simple: true });
const n = (t) => { try { return db.prepare('SELECT COUNT(*) c FROM ' + t).get().c; } catch (_) { return 'n/a'; } };
console.log('integrity_check:', ok);
console.log('staff accounts:', n('users'), '| menu items:', n('menu_items'), '| orders:', n('orders'));
process.exit(ok === 'ok' ? 0 : 1);
JS
chmod -R a+rX "$WORK"
log "checking the database inside a throw-away container"
docker run --rm --entrypoint node --tmpfs /work:rw,size=512m -v "$WORK:/restore:ro" "$IMG" /restore/verify.js
if [ "$MODE" = "--verify" ]; then log "OK: backup $STAMP is complete and readable"; exit 0; fi

[ "$CONFIRM" = "--yes" ] || { echo; echo "This REPLACES the live database and photos with backup $STAMP. Run again with --yes to proceed."; exit 1; }
log "taking a safety copy of the current data first"
"$APP_DIR/backup.sh" --if-running || log "WARNING: safety copy failed (continuing)"
"$APP_DIR/dc" stop app
VOL="$(docker volume ls -q | grep -E '(^|_)app-data$' | head -1)"
[ -n "$VOL" ] || { log "ERROR: could not find the app data volume"; exit 1; }
docker run --rm --user 0 --entrypoint sh -v "$VOL:/data" -v "$WORK:/restore:ro" "$IMG" -c '
  set -e
  rm -f /data/restaurant.db /data/restaurant.db-wal /data/restaurant.db-shm
  cp /restore/restaurant.db /data/restaurant.db
  rm -rf /data/uploads
  tar -xzf /restore/uploads.tar.gz -C /data
  chown -R node:node /data'
"$APP_DIR/dc" up -d app
cid="$("$APP_DIR/dc" ps -q app)"
status=starting
for _ in $(seq 1 60); do
  status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid" 2>/dev/null || echo missing)"
  [ "$status" = "healthy" ] && break
  sleep 2
done
[ "$status" = "healthy" ] || { log "ERROR: the app did not become healthy after the restore (status: $status). Check: sudo /opt/rqa/dc logs --tail 80 app"; exit 1; }
log "OK: restored backup $STAMP and the app is healthy"

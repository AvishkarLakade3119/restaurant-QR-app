#!/usr/bin/env bash
# Backs up the database and the uploaded photos to S3 (encrypted, kept 35 days).
#   sudo /opt/rqa/backup.sh               nightly by the systemd timer, or by hand
#   sudo /opt/rqa/backup.sh --if-running  skip quietly when the app is not running (used before deploys)
set -euo pipefail
export PATH="$PATH:/snap/bin"
APP_DIR="${APP_DIR:-/opt/rqa}"
# shellcheck disable=SC1091
source "${RQA_CONFIG:-/etc/rqa/config}"   # REGION ...
cd "$APP_DIR"
log() { echo "[$(date -u +%FT%TZ)] backup: $*"; }

CID="$(docker ps -qf name=rqa-app | head -1)"
if [ -z "$CID" ]; then
  if [ "${1:-}" = "--if-running" ]; then log "app is not running, nothing to back up"; exit 0; fi
  log "ERROR: the app container is not running"; exit 1
fi
BUCKET="$(grep -E '^BACKUP_BUCKET=' .env 2>/dev/null | cut -d= -f2- || true)"
[ -n "$BUCKET" ] || { log "ERROR: BACKUP_BUCKET is not set (apply the backup terraform, then redeploy)"; exit 1; }

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

log "copying the database through the app's own backup tool (consistent while running, integrity-checked)"
OUT="$(docker exec "$CID" node scripts/backup.js /data/backups)"
echo "$OUT"
FILE="$(echo "$OUT" | sed -n 's/^Backup saved: \(.*\) ([0-9]* KB)$/\1/p' | tail -1)"
[ -n "$FILE" ] || { log "ERROR: could not read the backup file name from the output above"; exit 1; }
docker cp "$CID:$FILE" "$WORK/restaurant.db"
gzip -9 "$WORK/restaurant.db"

log "packing uploaded photos"
docker exec "$CID" tar -C /data -czf - uploads > "$WORK/uploads.tar.gz"

TAG="$(cat current_tag 2>/dev/null || echo unknown)"
( cd "$WORK" && sha256sum restaurant.db.gz uploads.tar.gz > SHA256SUMS )
printf '{"stamp":"%s","app_tag":"%s","database_bytes":%s,"uploads_bytes":%s}\n' \
  "$STAMP" "$TAG" "$(stat -c %s "$WORK/restaurant.db.gz")" "$(stat -c %s "$WORK/uploads.tar.gz")" > "$WORK/manifest.json"

PREFIX="s3://$BUCKET/backups/$STAMP"
for f in restaurant.db.gz uploads.tar.gz SHA256SUMS manifest.json; do   # manifest last: its presence means "complete"
  aws s3 cp "$WORK/$f" "$PREFIX/$f" --region "$REGION" --only-show-errors
done
aws s3api head-object --bucket "$BUCKET" --key "backups/$STAMP/manifest.json" --region "$REGION" > /dev/null

STATE_DIR="${RQA_STATE_DIR:-/var/lib/rqa}"
mkdir -p "$STATE_DIR"
echo "$STAMP" > "$STATE_DIR/last_backup"
log "OK: $PREFIX (database $(du -h "$WORK/restaurant.db.gz" | cut -f1), photos $(du -h "$WORK/uploads.tar.gz" | cut -f1))"

#!/usr/bin/env bash
# Health watchdog. Runs every 5 minutes (systemd timer). Sends a phone alert (ntfy.sh) when something is wrong,
# a reminder every 6 hours while it stays wrong, and a "recovered" message when it is fixed.
# Also pings a dead-man's-switch URL (healthchecks.io) so you hear about it if the whole server goes silent.
#   sudo /opt/rqa/watchdog.sh            run the checks now
#   sudo /opt/rqa/watchdog.sh --test     send a test alert to your phone
set -uo pipefail   # no -e on purpose: every check must run even if one fails
export PATH="$PATH:/snap/bin"
APP_DIR="${APP_DIR:-/opt/rqa}"
# shellcheck disable=SC1091
source "${RQA_CONFIG:-/etc/rqa/config}"
cd "$APP_DIR"
STATE_DIR="${RQA_STATE_DIR:-/var/lib/rqa}"; mkdir -p "$STATE_DIR"
setting() { grep -E "^$1=" .env 2>/dev/null | cut -d= -f2- || true; }
TOPIC="$(setting ALERT_NTFY_TOPIC)"; PING="$(setting HEALTHCHECK_PING_URL)"; DOMAIN_NAME="$(setting DOMAIN)"; TOKEN="$(setting METRICS_TOKEN)"
NAME="${ENVIRONMENT:-server}"

notify() {  # notify <priority> <title> <message>
  [ -n "$TOPIC" ] || { echo "no ALERT_NTFY_TOPIC set; would send: $2 - $3"; return 0; }
  curl -fsS -m 15 -H "Title: $2" -H "Priority: $1" -d "$3" "https://ntfy.sh/$TOPIC" > /dev/null || echo "WARNING: could not deliver the alert"
}
if [ "${1:-}" = "--test" ]; then notify default "Restaurant $NAME" "Test alert: the watchdog can reach your phone."; echo "test alert sent"; exit 0; fi

problems=()
# 1. containers
CID="$(docker ps -qf name=rqa-app | head -1)"
if [ -z "$CID" ]; then problems+=("app container is not running")
else
  health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$CID" 2>/dev/null || echo unknown)"
  [ "$health" = "healthy" ] || problems+=("app health check says: $health")
fi
[ -n "$(docker ps -qf name=rqa-caddy)" ] || problems+=("web proxy (caddy) is not running")

# 2. the public website, the way a customer sees it
if [ -n "$DOMAIN_NAME" ]; then
  curl -fsS -m 10 -o /dev/null "https://$DOMAIN_NAME/order" || problems+=("website is not answering over HTTPS")
  days="$(echo | openssl s_client -connect "$DOMAIN_NAME:443" -servername "$DOMAIN_NAME" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 | xargs -I{} date -d "{}" +%s 2>/dev/null | awk -v now="$(date +%s)" '{print int(($1-now)/86400)}')"
  if [ -n "${days:-}" ] && [ "$days" -lt 10 ]; then problems+=("HTTPS certificate expires in $days days (auto-renewal is failing)"); fi
fi

# 3. disk and memory
used="$(df --output=pcent / | tail -1 | tr -dc '0-9')"
[ "${used:-0}" -lt 85 ] || problems+=("disk is ${used}% full")
avail="$(awk '/MemAvailable/ {print int($2/1024)}' "${RQA_MEMINFO:-/proc/meminfo}")"
[ "${avail:-999}" -ge 100 ] || problems+=("low memory: only ${avail} MB free")

# 4. backups: last successful one must be under 26 hours old
up_h="$(awk '{print int($1/3600)}' "${RQA_UPTIME:-/proc/uptime}")"
if [ -f "$STATE_DIR/last_backup" ]; then
  s="$(cat "$STATE_DIR/last_backup")"
  then_ts="$(date -u -d "${s:0:4}-${s:4:2}-${s:6:2} ${s:9:2}:${s:11:2}:${s:13:2}" +%s 2>/dev/null || echo 0)"
  age_h=$(( ($(date +%s) - then_ts) / 3600 ))
  [ "$age_h" -lt 26 ] || problems+=("last successful backup was $age_h hours ago")
elif [ -n "$(setting BACKUP_BUCKET)" ] && [ "${up_h:-0}" -gt 30 ]; then
  problems+=("no backup has ever completed")
fi

# 5. business signal from the app's own metrics: an order waiting for staff confirmation
if [ -n "$CID" ] && [ -n "$TOKEN" ]; then
  m="$(docker exec -e T="$TOKEN" "$CID" node -e "fetch('http://127.0.0.1:3000/metrics',{headers:{authorization:'Bearer '+process.env.T}}).then(r=>r.text()).then(t=>console.log(t))" 2>/dev/null || true)"
  wait_s="$(echo "$m" | awk '/^rqa_oldest_unconfirmed_order_age_seconds / {print int($2)}')"
  if [ -n "${wait_s:-}" ] && [ "$wait_s" -gt 600 ]; then problems+=("an order has waited $(( wait_s / 60 )) minutes for staff to confirm it"); fi
fi

# ---- alert only on change, remind every 6 hours, announce recovery
now="$(date +%s)"; cur="$(printf '%s; ' "${problems[@]:-}")"
prev="$(cat "$STATE_DIR/watchdog_problems" 2>/dev/null || true)"; last_alert="$(cat "$STATE_DIR/watchdog_last_alert" 2>/dev/null || echo 0)"
if [ "${#problems[@]}" -gt 0 ]; then
  echo "PROBLEMS: $cur"
  if [ "$cur" != "$prev" ] || [ $(( now - last_alert )) -ge 21600 ]; then
    notify high "PROBLEM on restaurant $NAME" "$cur"; echo "$now" > "$STATE_DIR/watchdog_last_alert"
  fi
  echo "$cur" > "$STATE_DIR/watchdog_problems"
else
  echo "all checks passed"
  if [ -n "$prev" ]; then notify default "Restaurant $NAME recovered" "All checks are passing again."; fi
  : > "$STATE_DIR/watchdog_problems"
fi
[ -z "$PING" ] || curl -fsS -m 10 --retry 3 -o /dev/null "$PING" || echo "WARNING: could not reach the heartbeat URL"
exit 0

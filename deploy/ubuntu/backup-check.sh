#!/usr/bin/env bash
# Alerts when the nightly backup failed or is older than 36 hours (run hourly by bills-backup-check.timer).
# Always logs (journalctl -t bills-backup-check); also emails BACKUP_ALERT_EMAIL when `mail` is installed.
set -uo pipefail
source /opt/bills/backup.env
max_age=$(( ${BACKUP_MAX_AGE_HOURS:-36} * 3600 ))
problem=""
if [[ -f "$BACKUP_DIR/last-failure" ]]; then
  problem="last backup failed: $(cat "$BACKUP_DIR/last-failure")"
elif [[ ! -f "$BACKUP_DIR/last-success" ]]; then
  problem="no successful backup recorded in $BACKUP_DIR"
else
  age=$(( $(date +%s) - $(date -d "$(cat "$BACKUP_DIR/last-success")" +%s) ))
  (( age > max_age )) && problem="last successful backup is $(( age / 3600 )) hours old"
fi
if [[ -n "$problem" ]]; then
  logger -p user.err -t bills-backup-check "ALERT: $problem"
  if [[ -n "${BACKUP_ALERT_EMAIL:-}" ]] && command -v mail >/dev/null; then
    echo "$problem" | mail -s "bills backup ALERT on $(hostname)" "$BACKUP_ALERT_EMAIL"
  fi
  exit 1
fi
logger -t bills-backup-check "ok: last backup $(cat "$BACKUP_DIR/last-success")"

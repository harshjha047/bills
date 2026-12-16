#!/usr/bin/env bash
# Nightly backup of the bills database and PDF store (run by bills-backup.timer as root).
#   BACKUP_DIR/YYYY-MM-DD/{mongo.archive.gz, store/, SHA256SUMS}; unchanged PDFs are hard-linked to the
#   previous day's copy, so 30 days cost little more than one. Keeps BACKUP_KEEP days.
#   Offsite (optional): BACKUP_OFFSITE=remote:path copies each day's dump and the store with rclone.
# Settings come from /opt/bills/backup.env. Writes BACKUP_DIR/last-success on success; a failure writes
# BACKUP_DIR/last-failure and a log line tagged bills-backup, which backup-check.sh alerts on.
set -euo pipefail
umask 077
source /opt/bills/backup.env
: "${BACKUP_DIR:?}" "${STORE_DIR:=/opt/bills/storage/pdfs}" "${BACKUP_KEEP:=30}"
: "${MONGO_CONTAINER:=bills-mongo}" "${RCLONE_CONFIG:=/home/harsh-jha/.config/rclone/rclone.conf}"

log() { logger -t bills-backup "$*"; echo "$*"; }
fail() { log "FAILED: $*"; echo "$(date -Is) $*" > "$BACKUP_DIR/last-failure"; exit 1; }
trap 'fail "line $LINENO"' ERR

mount_point=$(dirname "$BACKUP_DIR")
mountpoint -q "$mount_point" || { log "FAILED: backup disk not mounted at $mount_point"; exit 1; }
mkdir -p "$BACKUP_DIR"
exec 9>"$BACKUP_DIR/.lock"
flock -n 9 || fail "another backup is running"

day=$(date +%F)
work="$BACKUP_DIR/$day.partial"
prev=$(ls -1d "$BACKUP_DIR"/20??-??-?? 2>/dev/null | grep -v "/$day$" | tail -1 || true)
rm -rf -- "$work"
mkdir -p "$work"

log "dumping database"
# Credentials stay inside the container's environment; nothing secret appears on a command line.
docker exec "$MONGO_CONTAINER" sh -c 'exec mongodump --quiet --username "$MONGO_INITDB_ROOT_USERNAME" --password "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db "$MONGO_DB" --archive --gzip' > "$work/mongo.archive.gz"
test -s "$work/mongo.archive.gz"

log "copying store"
rsync -a --delete --exclude /tmp/ --exclude /ingest/ ${prev:+--link-dest="$prev/store"} "$STORE_DIR/" "$work/store/"
(cd "$work" && sha256sum mongo.archive.gz > SHA256SUMS)

rm -rf -- "${BACKUP_DIR:?}/$day"
mv "$work" "$BACKUP_DIR/$day"
ls -1d "$BACKUP_DIR"/20??-??-?? | head -n -"$BACKUP_KEEP" | xargs -r rm -rf --
log "local backup done: $BACKUP_DIR/$day ($(find "$BACKUP_DIR/$day/store" -type f | wc -l) files)"

if [[ -n "${BACKUP_OFFSITE:-}" ]]; then
  rc=(rclone --config "$RCLONE_CONFIG" --quiet)
  "${rc[@]}" copyto "$BACKUP_DIR/$day/mongo.archive.gz" "$BACKUP_OFFSITE/db/$day.archive.gz"
  # The store is content-addressed (a file never changes), so copy never needs to overwrite or delete.
  "${rc[@]}" copy "$BACKUP_DIR/$day/store" "$BACKUP_OFFSITE/store" --checksum
  "${rc[@]}" delete "$BACKUP_OFFSITE/db" --min-age "${BACKUP_KEEP}d"
  log "offsite copy done: $BACKUP_OFFSITE"
else
  log "WARNING: BACKUP_OFFSITE is not set, no offsite copy"
fi
date -Is > "$BACKUP_DIR/last-success"
rm -f -- "$BACKUP_DIR/last-failure"

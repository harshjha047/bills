#!/usr/bin/env bash
# Restore drill: restores the latest backup into a throwaway MongoDB container and runs check:integrity
# against the backup's own copy of the store. Touches nothing live. Run as root:
#   sudo /opt/bills/deploy/restore-drill.sh [backup-dir]     (default: newest in BACKUP_DIR)
# Passes only when the dump's checksum matches and check:integrity finds no problem.
set -euo pipefail
source /opt/bills/backup.env
backup=${1:-$(ls -1d "$BACKUP_DIR"/20??-??-?? | tail -1)}
name=bills-restore-drill
echo "Restore drill from $backup"
(cd "$backup" && sha256sum --quiet -c SHA256SUMS) && echo "dump checksum ok"

cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker network rm "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker network create --internal "$name" >/dev/null
docker run -d --name "$name" --network "$name" mongo:8.0 >/dev/null
until docker exec "$name" mongosh --quiet --eval 'db.adminCommand("ping").ok' >/dev/null 2>&1; do sleep 1; done
db=$(docker exec bills-mongo sh -c 'echo "$MONGO_DB"')
docker exec -i "$name" mongorestore --quiet --archive --gzip < "$backup/mongo.archive.gz"
echo "restored: $(docker exec "$name" mongosh --quiet "$db" --eval 'db.documents.countDocuments()') documents"

# The app's own check, from the deployed image, reading the backup's store read-only.
docker run --rm --network "$name" -v "$backup/store:/store:ro" \
  -e NODE_ENV=production -e ALLOWED_ORIGINS=https://drill.invalid \
  -e MONGO_URI="mongodb://$name:27017/$db" -e MONGO_DB="$db" -e STORE_DIR=/store \
  bills-api:local node dist/scripts/check-integrity.js
echo "RESTORE DRILL PASSED"

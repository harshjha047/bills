# Runbook: Bill Finder on the Ubuntu laptop

Everything below runs on the laptop (`ssh harsh-jha@<tailscale-ip>`), from `/opt/bills` unless stated.
The app is three Docker containers started by Compose: `bills-mongo`, `bills-api`, `bills-web`. Caddy
(`edge-caddy`, shared with other sites) serves `https://bills.harshjha.dev` to Tailscale devices only.

```
/opt/bills/
  .env, .db.env          app and database settings (secrets, mode 600, never in git)
  backup.env             backup settings (mode 600)
  compose.yaml, compose.override.yaml, Dockerfile    from deploy/ubuntu/ in the repo
  app/                   the code (sent by scripts/deploy-to-ubuntu); app.prev-*  previous versions
  storage/pdfs/          the PDF store (content-addressed: xx/<sha256>.pdf)
  backups/               one-off dumps (pre-migration, migration)
  deploy/                backup.sh, backup-check.sh, restore-drill.sh (installed copies)
/mnt/backup/bills-backups/YYYY-MM-DD/    nightly backups (second disk), 30 kept
gdrive:bills-backups/{db,store}          offsite copy (rclone, Google Drive)
```

Shorthand used below: `dc` = `sudo docker compose --env-file .db.env`

## Start, stop, status

| Task                   | Command                                                                                      |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| Status                 | `dc ps` (all three should say `healthy`)                                                     |
| Start everything       | `dc up -d --wait`                                                                            |
| Stop everything        | `dc down` (data stays: the database is in the `bills_mongo-data` volume, PDFs in `storage/`) |
| Restart the API only   | `sudo docker restart bills-api`                                                              |
| Health from the laptop | `curl -s https://bills.harshjha.dev/api/health` → `{"status":"ok",…,"db":"up"}`              |

Start on boot: Docker is enabled (`systemctl is-enabled docker`), and every container has
`restart: unless-stopped`, which also restarts a container that crashes.

## Logs

| What                   | Command                                        |
| ---------------------- | ---------------------------------------------- |
| API (requests, errors) | `sudo docker logs --since 1h bills-api`        |
| Web                    | `sudo docker logs --since 1h bills-web`        |
| MongoDB                | `sudo docker logs --since 1h bills-mongo`      |
| Caddy (HTTPS, 403s)    | `sudo docker logs --since 1h edge-caddy`       |
| Nightly backup         | `journalctl -t bills-backup --since yesterday` |
| Backup alerts          | `journalctl -t bills-backup-check -p err`      |
| Timers                 | `systemctl list-timers 'bills-*'`              |

Container logs rotate at 3 × 10 MB each. Logs never contain passwords, session ids, search terms or bill
contents.

## Checks

- Integrity (database and PDF store agree, every file's SHA-256): `sudo docker exec bills-api node dist/scripts/check-integrity.js`
- Parse quality per vendor: `sudo docker exec bills-api node dist/scripts/parse-quality.js` (CSV files are
  written inside the container under `/app/reports`; copy out with `sudo docker cp bills-api:/app/reports .`)
- Last backup: `sudo cat /mnt/backup/bills-backups/last-success`

## Backups

The nightly backup (`bills-backup.timer`, about 02:30) writes the database dump and a copy of the PDF store
to the second disk, then copies both to Google Drive. 30 daily copies are kept on each side (unchanged PDFs
are hard links, so 30 days take little more than one). An hourly check logs an alert if the last backup
failed or is older than 36 hours.

- Run one now: `sudo systemctl start bills-backup.service`
- Restore drill (safe, touches nothing live): `sudo /opt/bills/deploy/restore-drill.sh` → ends with
  `RESTORE DRILL PASSED`. Do this monthly.

## Restore (replace the live data with a backup)

1. Pick the backup: `ls /mnt/backup/bills-backups/` (or download one from Google Drive:
   `rclone copy gdrive:bills-backups/db/<day>.archive.gz .` and `rclone copy gdrive:bills-backups/store storage-restore/`).
2. Check it first: `sudo /opt/bills/deploy/restore-drill.sh /mnt/backup/bills-backups/<day>`.
3. Stop the API so nothing writes: `sudo docker stop bills-api bills-web`.
4. Restore the database (credentials stay inside the container):
   ```
   sudo docker exec -i bills-mongo sh -c 'exec mongorestore --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive --gzip --drop --nsInclude "$MONGO_DB.*"' < /mnt/backup/bills-backups/<day>/mongo.archive.gz
   ```
5. Restore the PDFs (adds missing files; existing ones are identical by design):
   `sudo rsync -a /mnt/backup/bills-backups/<day>/store/ /opt/bills/storage/pdfs/ && sudo chown -R harsh-jha: /opt/bills/storage/pdfs`
6. Start: `dc up -d --wait`, then run the integrity check above. It must print `OK: no problems`.

The pre-migration database (before the Phase 5 import was moved in) is
`/opt/bills/backups/pre-migration-20261216-132817.archive.gz`; restore it the same way (step 4).

## Update and roll back the app

From the development computer, in the repo:

```
UBUNTU_HOST=harsh-jha@<tailscale-ip> SSH_KEY=~/.ssh/<key> scripts/deploy-to-ubuntu
UBUNTU_HOST=harsh-jha@<tailscale-ip> SSH_KEY=~/.ssh/<key> scripts/deploy-to-ubuntu --rollback
```

Deploy sends the code, keeps the previous code (`app.prev-*`), images (`:prev`) and compose files
(`*.prev`), rebuilds and restarts. Rollback puts all three back. Database changes are additive (indexes,
validator), so rolling back the code does not need a database restore.

## When things go wrong

### The disk is full

1. See what is big: `df -h / /mnt/backup` and `sudo du -sh /opt/bills/* /var/lib/docker 2>/dev/null`.
2. Safe to remove: old code copies `sudo rm -rf /opt/bills/app.prev-<old>` (keep the newest),
   unused Docker images and build cache `sudo docker image prune -f && sudo docker builder prune -f`,
   one-off dumps in `/opt/bills/backups/` once a nightly backup is newer.
3. Not safe to remove: `storage/pdfs` (the bills), the `bills_mongo-data` volume, `/mnt/backup` (backups).
4. If `/mnt/backup` is full, lower `BACKUP_KEEP` in `/opt/bills/backup.env`; the next run prunes.
5. MongoDB stops writing when the disk is full; after freeing space, `dc up -d --wait` and run the
   integrity check.

### MongoDB will not start (`bills-mongo` restarting or unhealthy)

1. Read why: `sudo docker logs --tail 100 bills-mongo`.
2. Disk full → see above. Permissions or "lock file" errors after a crash → `dc down` then `dc up -d --wait`
   (MongoDB recovers from its journal on start).
3. "WiredTiger … corrupt", or it still will not start: rebuild the database from the last backup, keeping a
   copy of the broken data first.
   1. `sudo /opt/bills/deploy/restore-drill.sh` must pass (proves the backup is good).
   2. `dc down`
   3. Keep the broken files: `sudo docker run --rm -v bills_mongo-data:/from -v /mnt/backup/mongo-broken-$(date +%F):/to alpine cp -a /from/. /to/`
   4. `sudo docker volume rm bills_mongo-data`, then `dc up -d --wait` (a fresh database is created, with the app user).
   5. Follow "Restore" steps 4–6 with the latest backup.
4. The API waits for a healthy MongoDB and retries; it recovers by itself once MongoDB is back.

### The site does not open

- From the device: is Tailscale connected? Only Tailscale devices are let in (others get "Forbidden").
- On the laptop: `dc ps`, `sudo docker ps --filter name=edge-caddy`, `tailscale status`.
- Certificate: renewed by `certbot.timer` (DNS challenge); check `sudo certbot certificates`.

### Backup alert in the log

`journalctl -t bills-backup --since -2d` shows the failing step. Common causes: the second disk not
mounted (`mountpoint /mnt/backup`; `sudo mount /mnt/backup`), Google Drive token expired
(`rclone --config /home/harsh-jha/.config/rclone/rclone.conf lsd gdrive:` as harsh-jha; reconnect with
`rclone config reconnect gdrive:`), disk full. Then `sudo systemctl start bills-backup.service`.

#!/usr/bin/env bash
# One-time setup of nightly backups on the Ubuntu host. Run from this folder: sudo ./install-backups.sh
# Mounts the second disk (by UUID, nofail so boot never waits on it), installs the scripts and timers.
set -euo pipefail
DISK_UUID=${DISK_UUID:?set DISK_UUID to the backup disk partition UUID (sudo blkid)}
FSTYPE=${FSTYPE:-ntfs3}
mkdir -p /mnt/backup
if ! grep -q "$DISK_UUID" /etc/fstab; then
  cp /etc/fstab "/etc/fstab.bak.$(date +%F)"
  echo "UUID=$DISK_UUID /mnt/backup $FSTYPE nofail,uid=0,gid=0,umask=077,x-systemd.device-timeout=10s 0 0" >> /etc/fstab
  systemctl daemon-reload
fi
mountpoint -q /mnt/backup || mount /mnt/backup
install -d -m 700 /opt/bills/deploy /mnt/backup/bills-backups
install -m 700 backup.sh backup-check.sh restore-drill.sh /opt/bills/deploy/
[[ -f /opt/bills/backup.env ]] || install -m 600 backup.env.example /opt/bills/backup.env
install -m 644 bills-backup.service bills-backup.timer bills-backup-check.service bills-backup-check.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now bills-backup.timer bills-backup-check.timer
systemctl list-timers 'bills-*' --no-pager

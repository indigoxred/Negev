#!/bin/bash
# Unraid host only. Install outside all Negev container mounts.
set -euo pipefail
umask 077
mode=${1:-daily}
case "$mode" in daily|preupgrade|rehearsal) ;; *) exit 2;; esac
root=/mnt/cachev/appdata/negev-snapshots
report(){ docker exec Negev node src/admin/maintenance.mjs /data "$1"; }
failed=backup_failed
out=''
finish(){
  rc=$?
  if ((rc)); then
    logger -t negev-backup "Negev $mode job failed ($failed). Check snapshot permissions, storage and restore logs."
    report "$failed" || true
    if [[ -n "$out" && "$out" == "$root/$mode"/pending.???????? && -d "$out" && ! -L "$out" ]]; then
      rm -rf --one-file-system -- "$out"
    fi
  fi
}
trap finish EXIT
[[ -d "$root" && "$(realpath "$root")" == "$root" && "$(stat -c %u:%a "$root")" == 0:700 ]]
exec 8>"$root/.job-lock"
flock -n 8 || exit 3
report backup_attempt
base="$root/$mode"
mkdir -p "$base"
[[ ! -L "$base" && "$(stat -c %u:%a "$base")" == 0:700 ]]
out=$(mktemp -d "$base/pending.XXXXXXXX")
image=$(docker inspect -f '{{.Image}}' Negev)
[[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' Negev) == /mnt/cachev/appdata/negev ]]
docker inspect Negev > "$out/installed.json"
cp /boot/config/plugins/dockerMan/templates-user/my-Negev.xml "$out/template.xml"
(cd "$out"; sha256sum installed.json template.xml > configuration.sha256)
mkdir -m 700 "$out/payload"
chown 1000:1000 "$out/payload"
run=(docker run --rm --read-only --network none --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 --entrypoint node)
"${run[@]}" -v /mnt/cachev/appdata/negev:/data:ro -v "$out/payload":/snapshot "$image" src/admin/backup.mjs snapshot /data /snapshot/data
(cd "$out"; sha256sum -c configuration.sha256)
report backup_integrity
failed=restore_failed
"${run[@]}" --tmpfs /tmp:rw,noexec,nosuid,size=400m -v "$out/payload":/snapshot:ro -i "$image" --input-type=module > "$out/restore-proof.json" <<'NODE'
import {restore} from './src/admin/backup.mjs';
import {attest} from './src/admin/restore-receipt.mjs';
import {openShokoRescanLedger} from './src/acquisition/shoko-rescan-ledger.mjs';
console.error(restore('/snapshot/data','/tmp/restored'));
const proof=attest('/tmp/restored');
const ledger=openShokoRescanLedger('/tmp/restored/negev.sqlite');
console.error('recovered worker queue',ledger.listDue({nowMs:Date.now()}).length);
ledger.close();
console.log(JSON.stringify(proof));
NODE
[[ $(docker inspect -f '{{.Image}}' Negev) == "$image" ]]
docker exec -i Negev node src/admin/restore-receipt.mjs record /data < "$out/restore-proof.json"
failed=backup_failed
dest="$base/verified-$(date -u +%Y%m%dT%H%M%SZ)-${out##*.}"
touch "$out/.negev-job-v1"
mv -T "$out" "$dest"
out=''
report backup_success
echo "$dest"
if [[ "$mode" == daily ]]; then
  mapfile -t jobs < <(find "$base" -mindepth 1 -maxdepth 1 -type d -name 'verified-????????T??????Z-????????' | LC_ALL=C sort -r)
  for dir in "${jobs[@]:7}"; do
    [[ "$dir" == "$dest" ]] && continue
    [[ "$dir" =~ ^/mnt/cachev/appdata/negev-snapshots/daily/verified-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}$ && -f "$dir/.negev-job-v1" && ! -L "$dir" ]] || continue
    rm -rf --one-file-system -- "$dir"
  done
fi
logger -t negev-backup "Negev $mode snapshot and isolated restoration verified"

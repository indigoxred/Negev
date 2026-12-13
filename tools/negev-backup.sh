#!/bin/bash
# Unraid host only. Install outside all Negev container mounts.
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
mode=${1:-rehearsal}
case "$mode" in daily|preupgrade|rehearsal) ;; *) exit 2;; esac
root=/mnt/cachev/appdata/negev-snapshots
report(){
  local action=$1
  if [[ $mode == daily ]]; then action=daily_${action#backup_}; fi
  docker exec Negev node src/admin/maintenance.mjs /data "$action"
}
# Only cron may populate daily status. Allow the intervening shell used by crond.
check_scheduler(){
  [[ $mode == daily ]] || return 0
  local pid=$PPID
  for depth in 1 2 3; do
    case $(cat "/proc/$pid/comm") in
      crond) return 0;;
      sh|bash) pid=$(awk '/^PPid:/ {print $2}' "/proc/$pid/status");;
      *) return 1;;
    esac
  done
  return 1
}
check_scheduler
seal(){
  local dir=$1 name=$2
  (cd "$dir" && printf 'negev-daily-v2 %s\n' "$name" &&
    sha256sum restore-proof.json configuration.sha256 payload/data/manifest.json)
}
eligible(){
  local dir=$1 marker=$1/.negev-job-v2 file
  [[ ${dir##*/} =~ ^verified-[0-9]{8}T[0-9]{6}Z-[A-Za-z0-9]{8}$ &&
     -d $dir && ! -L $dir && $(stat -c %u:%a "$dir") == 0:700 &&
     ! -e $dir/.negev-job-v1 && ! -L $dir/.negev-job-v1 &&
     -f $marker && ! -L $marker && $(stat -c %u:%a:%h "$marker") == 0:600:1 &&
     ! -L $dir/payload && ! -L $dir/payload/data ]] || return 1
  for file in restore-proof.json configuration.sha256 installed.json template.xml payload/data/manifest.json payload/data/negev.sqlite; do
    [[ -f "$dir/$file" && -s "$dir/$file" && ! -L "$dir/$file" ]] || return 1
  done
  seal "$dir" "${dir##*/}" | cmp -s - "$marker"
}
rotate(){
  local dir
  local -a jobs=()
  # Bash expands this fixed-width UTC glob oldest first in the C locale.
  eligible "$dest"
  for dir in "$base"/verified-????????T??????Z-????????; do
    if eligible "$dir"; then jobs+=("$dir"); fi
  done
  local cutoff=$(( ${#jobs[@]} - 7 ))
  for ((i=0;i<cutoff;i++)); do
    dir=${jobs[i]}
    [[ "$dir" != "$dest" ]] || continue
    eligible "$dir"
    rm -rf --one-file-system -- "$dir"
  done
}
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
trap 'exit 143' TERM INT HUP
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
if [[ $mode == daily ]]; then
  seal "$out" "${dest##*/}" > "$out/.negev-job-v2"
fi
[[ ! -e $dest && ! -L $dest ]]
mv -T "$out" "$dest"
out=''
if [[ $mode == daily ]]; then
  failed=retention_failed
  rotate
  failed=backup_failed
fi
report backup_success
echo "$dest"
logger -t negev-backup "Negev $mode snapshot and isolated restoration verified"

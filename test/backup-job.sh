#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
export root="$tmp/snapshots" log="$tmp/log"
mkdir -m700 "$root" "$root/daily"
base="$root/daily"
# Exercise the shipped shell with fake Docker, syslog, template and scheduler only.
sed -e "s|^root=.*|root=$root|" -e "s|/boot/config/plugins/dockerMan/templates-user/my-Negev.xml|$tmp/template|" \
 -e 's/^chown .*$/true/' -e "s|0:700|$(id -u):700|g;s|0:600|$(id -u):600|g" -e 's/^check_scheduler$/true/' tools/negev-backup.sh > "$tmp/job"
grep -Fxq "root=$root" "$tmp/job"
echo template > "$tmp/template"
docker(){
 case "$*" in
  'inspect -f '*Mounts*) echo /mnt/cachev/appdata/negev;;
  'inspect '*) echo installed;;
  *maintenance.mjs*) echo "${@: -1}" >> "$log";;
  *backup.mjs*) [[ ${fault:-} != backup ]] || return 4
    if [[ ${fault:-} == interrupted ]];then kill -TERM "$BASHPID";fi
    local arg
    for arg;do if [[ "$arg" == *:/snapshot ]];then mkdir "${arg%:*}/data";echo db > "${arg%:*}/data/negev.sqlite";echo manifest > "${arg%:*}/data/manifest.json";fi;done;;
  *restore-receipt.mjs*) [[ ${fault:-} != receipt ]];;
  run*) cat >/dev/null;[[ ${fault:-} != restore ]] || return 5;echo proof;;
  *) return 15;;
 esac
}
logger(){ echo "$*" >> "$log"; }
rm(){ if [[ ${fault:-} == retention && "$*" == *verified-* ]];then return 8;fi; command rm "$@"; }
export -f docker logger rm
job(){ bash "$tmp/job" daily > "$tmp/last"; }
number(){ find "$base" -mindepth 1 -maxdepth 1 -type d -name 'verified-*'|wc -l; }
for i in {1..7};do job;done
sleep 1
[[ $(number) == 7 ]]
for i in {1..3};do mkdir "$base/verified-20990101T00000${i}Z-12345678";done
job
[[ $(number) == 10 ]] || { echo 'Unmarked directories displaced verified snapshots';exit 1; }
for i in {1..3};do [[ -d "$base/verified-20990101T00000${i}Z-12345678" ]];done
good=$(tail -1 "$tmp/last")
mkdir "$base/pending.AAAAAAAA" "$base/failed.AAAAAAAA" "$root/rehearsal" "$root/preupgrade"
for i in {4..8};do
 d="$base/verified-20990101T00000${i}Z-12345678"
 cp -a "$good" "$d"
 marker="$d/.negev-job-v2"
 case $i in
 4) echo invalid > "$marker";;
 5) rm "$marker";ln -s "$good/.negev-job-v2" "$marker";;
 6) rm "$d/restore-proof.json";;
 7) ln "$marker" "$tmp/duplicate";;
 8) touch "$d/.negev-job-v1";;
 esac
done
sleep 1
job
[[ $(number) == 15 ]]
for i in {1..8};do [[ -d "$base/verified-20990101T00000${i}Z-12345678" ]];done
sleep 1
fault=retention job && exit 1
grep -q daily_retention_failed "$log"
[[ $(number) == 16 ]]
before=$(find "$base" -name 'verified-*'|sort)
for fault in backup restore receipt interrupted;do
 export fault
 if job;then exit 1;fi
 [[ $(find "$base" -name 'verified-*'|sort) == "$before" ]]
done
unset fault
( exec 9>"$root/.job-lock";flock -n 9; if job;then exit 1;fi )
[[ $(find "$base" -name 'verified-*'|sort) == "$before" ]]
sleep 1
job
[[ $(number) == 15 && -d $(tail -1 "$tmp/last") && -d "$base/pending.AAAAAAAA" && -d "$base/failed.AAAAAAAA" && -d "$root/preupgrade" && -d "$root/rehearsal" ]]
grep -q daily_restore_failed "$log"
grep -q daily_failed "$log"
grep -q 'Negev daily job failed' "$log"
grep -q daily_success "$log"
echo 'Verified retention and failure controls passed'

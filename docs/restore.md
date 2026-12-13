# Backup and release procedure

Use a private local backup volume outside the installation, accessible only to the service user. Set umask 077. Never use a public share or commit snapshots. The default data layout includes session.key, secrets, the title list and negev.sqlite. Include any nonstandard credential mounts separately. Capture the private deployment template, container configuration and immutable image digest alongside the snapshot. Protect these like passwords.

Run from /app under the service account with a new destination and only the source and backup mounts. Schedule daily and before every upgrade. Suppress no failure. If a command exits nonzero, alert the owner, leave the prior verified backup in place and investigate free space and permissions.

    node src/admin/backup.mjs snapshot /data /backup/new
    node src/admin/backup.mjs verify /backup/new

Rehearse using the matched original image with Docker --network none, read-only backup and an empty temporary writable volume. Never attach production media, the Docker socket or the real database. Do not launch the service.

    node src/admin/backup.mjs restore /backup/new /scratch/restored

Compare schema, account, request, history, session, availability and queue totals. Verify the private configuration checksums separately. Test the restored queue offline. Keep seven daily and four weekly verified copies including one encrypted off-host copy. Manually retire only superseded snapshots after the replacement restore succeeds. Hashes detect damage, not malicious replacement. Maintain separate access control.

Before rollback stop all writers and preserve the current data. If the prior image supports the new schema, revert the image by digest. Otherwise restore the matched snapshot into a fresh private directory, confirm the service UID and file permissions, reconcile any post-snapshot writes, external transfers and swaps while offline. Never overlay old WAL files. Remove the copied manifest from the restored working data after validation. Only return to service when claims and external state agree.

Review weekly dependency proposals individually. Require frozen installation, production audit, unit, browser, Windows hashing, image smoke tests and historical upgrades before merge. Match release tag to Git commit and compare image and runtime source blob hashes, pin the deployed digest in the receipt, check public assets and integrity. Never auto-deploy a dependency proposal.

For reconstructed acceptance use Node 24, pnpm 11 and a complete git checkout with tags. Run pnpm install --frozen-lockfile, pnpm test and node tools/qualify-reconstructed-acceptance.mjs .superpowers/acceptance-evidence. Keep reports separate from original archives. The later handover regressions run in the normal test suite.

## What the dashboard measures

Provider times reflect real HTTP responses from the running process. A response cannot prove a particular title is available. Idle providers can show unknown or stale. The service samples the staging, holding and import filesystems every five minutes and again at send boundaries. The floor is one percent of the volume bounded between 1 and 20 GiB. Partial transfers are charged at full selected size until handoff. Space already occupied is reflected in filesystem free bytes. Each pure move requires one shared device. Unraid share free space does not guarantee placement on a specific member disk. Existing mount, identity and publication checks still apply. Storage pressure waits for a normal queue retry.

The latest 1,000 operator events are retained. The UI shows the newest 100 in a selected category. A missing restore receipt means that the running database has no recent recorded rehearsal. Keep the external checksum and restore evidence alongside each backup.

## Record the isolated restore test

After restoring and verifying a new snapshot, run `node src/admin/restore-receipt.mjs attest /tmp/restored` inside the isolated verifier before opening the restored database for writes. Keep stdout private. Check that the recovered worker queue can be read and that the saved configuration checksums match. Only after these checks pass, pipe the receipt into `docker exec -i Negev node src/admin/restore-receipt.mjs record /data` within five minutes. The application checks the installation key, build version and time, then records one event for the administrator. The verifier needs no production database or network access. A stale or missing receipt requires a new rehearsal.

## Review a private download

Retry verifies the same file. If it moved, a single-episode v1 torrent can be reconciled only with its stopped original transfer, every original piece, matching registration, exclusive ownership and fresh absence checks. Negev journals both manifests before publication. A missing descriptor, competing claim or ambiguous pack stays private.

Review replacement checks up to six eligible listings per search. Compare the episode, size, indexer, reported seeders and torrent hash. Auto confirmation expires after two minutes and permits only the displayed hash. The worker checks access, library state, downloads and claims again. Manual recovery returns the decision to the member. No action deletes the old private file.

## Unraid job for this installation

Install tools/negev-backup.sh as /boot/config/plugins/negev-backup/negev-backup.sh on the host. Use a root-only snapshot directory at /mnt/cachev/appdata/negev-snapshots. The script checks the installed data mount. It needs Docker on the host. Never mount the Docker socket into Negev.

With host approval install the dedicated /boot/config/plugins/dynamix/negev-backup.cron (Unraid ignores unregistered plugin directories) and run update_cron. Verify the installed line in crontab -c /etc/cron.d -l. Server time is JST.

    30 2 * * * /bin/bash /boot/config/plugins/negev-backup/negev-backup.sh daily

Before an upgrade run the same script with preupgrade and stop on nonzero exit. For the initial upgrade from 423 use the previous isolated snapshot procedure. A job snapshots data and protected host configuration, verifies hashes, restores into tmpfs without networking or provider mounts, opens the queue and submits the signed receipt. Only verified scheduled snapshots are rotated after seven successes. The job never removes pre-upgrade or pre-existing snapshots. A failed run reports to syslog and, if Negev is running, to Admin → Service status and event history → backups and restores. After 36 hours without success, investigate the scheduler, permissions and capacity. A missing result is unknown. Keep a separate protected off-host copy. To disable, remove only this dedicated cron file and run update_cron again.


The daily mode requires crond ancestry. Run rehearsal manually to test the installed script. It cannot advance scheduled success. Admin shows missing, overdue (36 hours) and failed scheduled jobs independently. Only verified daily directories with the name-bound v2 seal, protected permissions and required payload are counted before pruning. Never relabel older backups. A local snapshot on cachev does not survive loss of that pool.

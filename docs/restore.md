# Deployment rollback and integrity checks

Use a private local backup volume outside the installation, accessible only to the service user. Set umask 077. Never use a public share or commit snapshots. The default data layout includes session.key, secrets, the title list and negev.sqlite. Include any nonstandard credential mounts separately. Capture the private deployment template, container configuration and immutable image digest alongside the snapshot. Protect these like passwords.

Run from /app under the service account with a new destination and only the source and backup mounts. These are manual rollback tools. Negev does not schedule backups. If a command exits nonzero, alert the owner, leave the prior verified backup in place and investigate free space and permissions.

    node src/admin/backup.mjs snapshot /data /backup/new
    node src/admin/backup.mjs verify /backup/new

Rehearse using the matched original image with Docker --network none, read-only backup and an empty temporary writable volume. Never attach production media, the Docker socket or the real database. Do not launch the service.

    node src/admin/backup.mjs restore /backup/new /scratch/restored

Compare schema, account, request, history, session, availability and queue totals. Verify the private configuration checksums separately. Test the restored queue offline. Preserve existing recovery data. Hashes detect damage, not malicious replacement. Maintain separate access control.

Before rollback stop all writers and preserve the current data. If the prior image supports the new schema, revert the image by digest. Otherwise restore the matched snapshot into a fresh private directory, confirm the service UID and file permissions, reconcile any post-snapshot writes, external transfers and swaps while offline. Never overlay old WAL files. Remove the copied manifest from the restored working data after validation. Only return to service when claims and external state agree.

Review weekly dependency proposals individually. Require frozen installation, production audit, unit, browser, Windows hashing, image smoke tests and historical upgrades before merge. Match release tag to Git commit and compare image and runtime source blob hashes, pin the deployed digest in the receipt, check public assets and integrity. Never auto-deploy a dependency proposal.

For reconstructed acceptance use Node 24, pnpm 11 and a complete git checkout with tags. Run pnpm install --frozen-lockfile, pnpm test and node tools/qualify-reconstructed-acceptance.mjs .superpowers/acceptance-evidence. Keep reports separate from original archives. The later handover regressions run in the normal test suite.

## What the dashboard measures

Provider times reflect real HTTP responses from the running process. A response cannot prove a particular title is available. Idle providers can show unknown or stale. Check free space at the configured Import before enabling transfers. Storage pressure can defer new work. Keep existing registrations and claims through rollback.

Admin retains the latest 1,000 operator events and displays up to 100 per page.

## Acquisition checks before and after release

Check that no Add or Start is in flight and all ownership and compatibility guards pass. A durably started independent transfer with corroborated progress may continue. Keep qBittorrent and its network path unchanged. Preserve a compatible rollback image and the current ledger, including requests saved during the window.

Compare protected state and integrity after restart. Account for any independently corroborated new completions. Verify the intended image, health, assets and access controls. Check [native delivery](acquisition-recovery.md) using existing records only. Never restore an old snapshot over new work or restart a download to test the release.

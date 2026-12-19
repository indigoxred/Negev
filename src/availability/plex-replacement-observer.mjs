import { missingLeaf } from './historical-leaf.mjs';
import { createHash } from 'node:crypto';
import { readShokoFileCandidate } from './shoko-file-candidate.mjs';
import { readPlexReplacementRoster } from './plex-replacement-roster.mjs';
import { advancePlexReplacementCheck } from './plex-replacement-checks.mjs';
import { localPath, validMount } from './known-card-availability.mjs';
import { provePhysicalPlexPart } from './physical-plex-part.mjs';
import { hasTarget, confirmReplacementBindings, replacementBinding } from './plex-replacement-bindings.mjs';

const unavailable = () => ({ state: 'unavailable' });
const available = () => ({ state: 'available' });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function createPlexReplacementObserver({ plexBaseUrl, plexToken, shokoBaseUrl, shokoApiKey,
  shokoMount, plexMounts, readFileMutationRevision = () => 0, readCard, fetchImpl, checks, now, runShoko = operation => operation() }) {
  const working = new Set();
  const mounts = plexMounts.filter(validMount);
  const physical = (part, sourcePath, readByte) => {
    const mount = mounts.find(candidate => localPath(part.plexPath, candidate));
    const shokoPath = localPath(sourcePath, shokoMount);
    if (!mount || !shokoPath) return unavailable();
    return provePhysicalPlexPart({ shokoPath, shokoRoot: shokoMount.localRoot,
      plexPath: localPath(part.plexPath, mount), plexRoot: mount.localRoot,
      expectedSize: part.size, includeRevision: true, readByte });
  };

  return async ({ identity, sections, generation, isCurrent, nominateFiles, sweep, importFingerprint, expectedCohort }) => {
    if (!validMount(shokoMount) || !mounts.length) return unavailable();
    const targetKey = digest([identity.anidbId, identity.episodeId]);
    const key = targetKey + ':' + sweep;
    if (working.has(targetKey)) return { state: 'continuing' };
    working.add(targetKey);
    try {
      const signal = AbortSignal.timeout(15_000);
      const boundedFetch = (url, options) => fetchImpl(url, { ...options,
        signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal });
      const fingerprints = [];
      const cohorts = [];
      const parts = [];
      let tombstone;
      for (const libraryId of sections) {
        const roster = await readPlexReplacementRoster({ baseUrl: plexBaseUrl, token: plexToken,
          libraryId, identity, fetchImpl: boundedFetch, signal, includeParts: true });
        if (roster.state !== 'complete' || !isCurrent()) return unavailable();
        for (const ratingKey of roster.keys) {
          const card = await readCard({ libraryId, ratingKey, expectedType: 'episode' }, boundedFetch);
          if (card.state === 'ok' && card.parts.some(part => part.confirmedAccessible)) return available();
          // A single stale entry must agree with the exact Shoko episode,
          // show, size and an independently missing Plex leaf. Multiple
          // entries, alternate versions, unreadable or dangling links hold.
          if (identity.missing && !tombstone && card.state === 'ok' &&
              card.complete === true && card.parts.length === 1) {
            const [part] = card.parts;
            const mapped = mounts.filter(m => localPath(part.plexPath, m));
            if (part.confirmedMissing && part.size === identity.missing.size &&
                part.itemGuid === 'tv.plex.agents.custom.shoko://episode/e'+identity.shokoEpisodeId &&
                part.showGuid === 'tv.plex.agents.custom.shoko://show/'+identity.shokoSeriesId &&
                mapped.length === 1) {
              const anchor = await missingLeaf(part.plexPath, mapped[0]);
              if (anchor) {
                tombstone = [libraryId, ratingKey, part.partId, part.plexPath, anchor];
                continue;
              }
            }
          }
          // A retained identity match with ambiguous or unreadable media is
          // insufficient evidence to either publish or authorize replacement.
          return unavailable();
        }
        parts.push(...roster.parts);
        fingerprints.push([libraryId, roster.fingerprint]);
        cohorts.push([libraryId, roster.cohort]);
      }
      // Require a corroborating live roster, never an empty or unmapped library.
      if (identity.missing && !parts.length) return unavailable();
      if (tombstone) cohorts.push(tombstone);
      const cards = new Map();
      const fingerprint = digest([generation, identity, importFingerprint,
        shokoMount, mounts, cohorts]);
      const nominatedFile = part => {
        const fileIds = nominateFiles(part);
        return fileIds.length === 1 ? fileIds[0] : null;
      };
      const revisionValid = (part, witness) => isCurrent() &&
        nominatedFile(part) === witness.fileId &&
        readFileMutationRevision(witness.fileId) === witness.fileRevision;
      const result = await advancePlexReplacementCheck({ key, fingerprint, parts, checks, now, signal,
        verify: async part => {
          const { libraryId, ratingKey, partId } = part;
          const cardKey = `${libraryId}:${ratingKey}`;
          if (!cards.has(cardKey)) cards.set(cardKey, await readCard({ libraryId, ratingKey,
            expectedType: 'episode' }, boundedFetch));
          const card = cards.get(cardKey);
          if (card.state !== 'ok' || card.complete !== true || card.parts.length !== part.cardPartCount ||
              !card.parts.some(row => row.partId === partId && row.plexPath === part.plexPath &&
                row.size === part.size && row.confirmedAccessible)) return unavailable();
          const fileId = nominatedFile(part);
          if (fileId === null) return unavailable();
          const fileRevision = readFileMutationRevision(fileId);
          const file = await runShoko(() => readShokoFileCandidate({ baseUrl: shokoBaseUrl, apiKey: shokoApiKey,
            fileId, fetchImpl: boundedFetch }));
          if (file.state !== 'candidate' || file.size !== part.size) return unavailable();
          for (const sourcePath of file.sourcePaths) {
            const proof = await physical(part, sourcePath, true);
            if (signal.aborted || !revisionValid(part, { fileId, fileRevision })) return unavailable();
            if (proof.state !== 'same_file') continue;
            if (hasTarget(file,identity,part)) return available();
            return { state: 'disjoint', fileId, fileRevision, sourcePath, physicalRevision: proof.revision,
              binding: replacementBinding(file) };
          }
          return unavailable();
        },
        validateBindings: witnesses => confirmReplacementBindings({ identity, parts, witnesses,
          requireNeighbor: Boolean(identity.missing && !tombstone),
          plexBaseUrl, plexToken, shokoBaseUrl, shokoApiKey, shokoMount, fetchImpl: boundedFetch, signal, runShoko }),
        validate: async (part, witness) => {
          if (!revisionValid(part, witness)) return false;
          const proof = await physical(part, witness.sourcePath, false);
          return proof.state === 'same_file' && proof.revision === witness.physicalRevision;
        },
        validateSnapshot: witnesses => witnesses.every((witness, index) => revisionValid(parts[index], witness)),
      });
      if (!isCurrent()) return unavailable();
      if (result.state !== 'absent') return result;
      if (expectedCohort && expectedCohort !== result.fingerprint) {
        // A remote binding change may be visible to one sweep before the
        // local event ledger or file revision changes. Start both over so
        // neither of the mutually inconsistent negative sets can authorize.
        checks.clear(targetKey + ':1');
        checks.clear(targetKey + ':2');
        return { state: 'continuing' };
      }
      return { state: 'absent', cohort: result.fingerprint,
        fingerprint: digest([fingerprints, result.fingerprint]) };
    } finally { working.delete(targetKey); }
  };
}

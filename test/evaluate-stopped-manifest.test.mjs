import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateStoppedManifest } from '../src/acquisition/evaluate-stopped-manifest.mjs';

const hash = 'a'.repeat(40);
const expected = { hash, category: 'negev', savePath: `/Downloads/negev/${hash}` };
const torrent = {
  hash, category: 'negev', save_path: expected.savePath,
  state: 'stoppedDL', progress: 0, downloaded: 0,
  auto_tmm: false, force_start: false,
};
const video = { index: 0, name: 'Show/01.mkv', size: 1_000, priority: 1, progress: 0 };

test('a server-mapped unrequested episode must be excluded and re-observed before start', () => {
  const extra={...video,index:1,name:'Show/02.mkv'};
  const input={torrent,files:[video,extra],expected,plannedFileNames:[video.name],excludedFileNames:[extra.name]};
  assert.equal(evaluateStoppedManifest({...input,allowSelectedPassive:true}).state,'manifest_needs_exclusions');
  assert.equal(evaluateStoppedManifest(input).state,'held');
  assert.equal(evaluateStoppedManifest({...input,files:[video,{...extra,priority:0}]}).state,'manifest_safe');
  assert.equal(evaluateStoppedManifest({...input,excludedFileNames:[video.name],allowSelectedPassive:true}).state,'held');
});

test('accepts the exact configured qBittorrent root and rejects the default root', () => {
  const custom = { ...expected, savePath: `/data/torrents/negev/${hash}` };
  const observed = { ...torrent, save_path: custom.savePath };
  assert.equal(evaluateStoppedManifest({ torrent: observed, files: [video],
    expected: custom, saveRoot: '/data/torrents/negev' }).state, 'manifest_safe');
  assert.throws(() => evaluateStoppedManifest({ torrent: observed,
    files: [video], expected: custom }), TypeError);
});

test('accepts only a stopped, untouched torrent with selected videos and subtitles', () => {
  const files = [video,
    { index: 1, name: 'Show/01.ass', size: 100, priority: 1, progress: 0 },
    { index: 2, name: 'Show/readme.txt', size: 20, priority: 0, progress: 0 }];
  assert.deepEqual(evaluateStoppedManifest({ torrent, files, expected }), {
    state: 'manifest_safe',
    videos: [{ index: 0, name: 'Show/01.mkv', size: 1_000 }],
    subtitles: [{ index: 1, name: 'Show/01.ass', size: 100 }],
  });
});

test('holds a running, changed, existing, or wrong-owner torrent', () => {
  for (const change of [
    { state: 'downloading' }, { state: 'checkingDL' },
    { progress: 0.01 }, { downloaded: 100 },
    { auto_tmm: true }, { force_start: true },
  ]) assert.deepEqual(evaluateStoppedManifest({ torrent: { ...torrent, ...change }, files: [video], expected }),
    { state: 'held', reason: 'not_pristine_stopped' });
  assert.equal(evaluateStoppedManifest({ torrent: { ...torrent, hash: 'b'.repeat(40) }, files: [video], expected }).reason,
    'wrong_torrent_owner');
  assert.equal(evaluateStoppedManifest({ torrent: { ...torrent, category: 'Sonarr' }, files: [video], expected }).reason,
    'wrong_torrent_owner');
  assert.equal(evaluateStoppedManifest({ torrent: { ...torrent, save_path: '/Shoko' }, files: [video], expected }).reason,
    'wrong_save_path');
});

test('holds unsafe names even when excluded and any selected unexpected type', () => {
  for (const name of ['../escape.mkv', '/root/01.mkv', 'Show\\01.mkv', 'Show/run.sh',
    'Show/setup.exe', 'Show/episode.mkv.exe', 'Show/one\0.mkv',
    'Show/payload.py', 'Show/archive.zip']) {
    assert.equal(evaluateStoppedManifest({ torrent,
      files: [video, { index: 1, name, size: 2, priority: 0, progress: 0 }], expected }).reason,
    'unsafe_file');
  }
  assert.equal(evaluateStoppedManifest({ torrent,
    files: [video, { index: 1, name: 'Show/readme.txt', size: 2, priority: 1, progress: 0 }], expected }).reason,
    'unexpected_selected_file');
});

test('can identify passive files that need exclusion while torrent stays stopped', () => {
  const files = [video, { index: 1, name: 'Show/readme.nfo', size: 20,
    priority: 1, progress: 0 }];
  assert.deepEqual(evaluateStoppedManifest({ torrent, files, expected,
    allowSelectedPassive: true }), {
    state: 'manifest_needs_exclusions', passive: [{ index: 1,
      name: 'Show/readme.nfo', size: 20 }],
  });
  assert.deepEqual(evaluateStoppedManifest({ torrent, files, expected }),
    { state: 'held', reason: 'unexpected_selected_file' });
  assert.equal(evaluateStoppedManifest({ torrent, files: [video, {
    ...files[1], name: 'Show/run.exe' }], expected,
  allowSelectedPassive: true }).reason, 'unsafe_file');
});

test('a FLAC soundtrack must be deselected before start and cannot hide an unsafe filename', () => {
  const audio = { ...video, index: 1, name: 'Show/CD/Disc One/01.flac' };
  const input = { torrent, files: [video, audio], expected, plannedFileNames: [video.name] };
  assert.equal(evaluateStoppedManifest({ ...input, allowSelectedPassive: true }).state, 'manifest_needs_exclusions');
  assert.equal(evaluateStoppedManifest(input).reason, 'unexpected_selected_file');
  assert.equal(evaluateStoppedManifest({ ...input, files: [video, { ...audio, priority: 0 }] }).state, 'manifest_safe');
  for (const name of ['CD/../escape.flac', 'CD/01.flac.exe', 'Show/episode.flac']) {
    assert.equal(evaluateStoppedManifest({ ...input, files: [video, { ...audio, name, priority: 0 }] }).reason, 'unsafe_file');
  }
});

test('only an explicitly named optional clip can be excluded before download', () => {
  const clip = { index: 1, name: 'Show/NCOP.mkv', size: 200,
    priority: 1, progress: 0 };
  assert.deepEqual(evaluateStoppedManifest({ torrent, files: [video, clip], expected,
    allowSelectedPassive: true, plannedFileNames: ['Show/01.mkv'] }), {
    state: 'manifest_needs_exclusions', passive: [{ index: 1,
      name: 'Show/NCOP.mkv', size: 200 }],
  });
  assert.equal(evaluateStoppedManifest({ torrent, files: [video, clip], expected,
    plannedFileNames: ['Show/01.mkv'] }).reason, 'unexpected_selected_file');
  assert.equal(evaluateStoppedManifest({ torrent, files: [video, clip], expected,
    allowSelectedPassive: true, plannedFileNames: ['Show/01.mkv', 'Show/NCOP.mkv'] }).state, 'manifest_safe');
});

test('a separately named Specials video is excluded only when outside the exact file plan', () => {
  const extra = { index: 1, name: 'Specials/Show_07_[DVD].mkv',
    size: 200, priority: 1, progress: 0 };
  const proposed = evaluateStoppedManifest({ torrent, files: [video, extra],
    expected, allowSelectedPassive: true, plannedFileNames: [video.name] });
  assert.deepEqual(proposed, { state: 'manifest_needs_exclusions',
    passive: [{ index: 1, name: extra.name, size: 200 }] });
  assert.equal(evaluateStoppedManifest({ torrent, files: [video, extra],
    expected, plannedFileNames: [video.name] }).reason, 'unexpected_selected_file');
  assert.equal(evaluateStoppedManifest({ torrent, files: [video,
    { ...extra, priority: 0 }], expected,
    plannedFileNames: [video.name] }).state, 'manifest_safe');
});

test('holds duplicate, incomplete, empty, or excessive manifests', () => {
  for (const files of [[], [video, { ...video }], [video, { ...video, index: 1 }],
    [{ ...video, size: 0 }], [{ ...video, progress: 0.1 }],
    [{ ...video, priority: 0 }], Array.from({ length: 501 }, (_, index) => ({ ...video, index, name: `${index}.mkv` }))]) {
    assert.equal(evaluateStoppedManifest({ torrent, files, expected }).state, 'held');
  }
  assert.throws(() => evaluateStoppedManifest({ torrent, files: [video], expected: { ...expected, hash: 'bad' } }), TypeError);
});

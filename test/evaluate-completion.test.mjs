import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateCompletion } from './helpers/historical-evaluate-completion.mjs';

const hash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const expected = { hash, category: 'negev', savePath: '/negev-stage' };
const torrent = {
  hash, category: 'negev', save_path: '/negev-stage',
  state: 'pausedUP', progress: 1, amount_left: 0, auto_tmm: false, force_start: false,
};
const video = { index: 0, name: 'Show/episode.mkv', size: 12345, progress: 1, priority: 1, is_seed: true };

test('accepts a complete selected video and ignores an excluded extra', () => {
  const files = [video, { index: 1, name: 'Show/release.nfo', size: 10, progress: 0, priority: 0, is_seed: false }];
  assert.deepEqual(evaluateCompletion({ torrent, files, expected }), {
    state: 'complete', files: [{ index: 0, name: 'Show/episode.mkv', size: 12345 }], subtitles: [],
  });
});

test('an excluded soundtrack never becomes a completed or publishable file', () => {
  const audio = { ...video, index: 1, name: 'Show/CD/Disc One/01.flac', is_seed: false };
  assert.equal(evaluateCompletion({ torrent, files: [video, audio], expected }).reason, 'unsafe_selected_file');
  assert.deepEqual(evaluateCompletion({ torrent, files: [video, { ...audio, priority: 0 }], expected }), {
    state: 'complete', files: [{ index: 0, name: video.name, size: video.size }], subtitles: [],
  });
});

test('a completed selected subtitle accompanies the verified video', () => {
  const subtitle = { ...video, index: 1, name: 'Show/episode.en.srt', size: 1200 };
  assert.deepEqual(evaluateCompletion({ torrent, files: [video, subtitle], expected }), {
    state: 'complete', files: [{ index: 0, name: video.name, size: video.size }],
    subtitles: [{ index: 1, name: subtitle.name, size: subtitle.size }],
  });
});

test('accepts a complete multi-file torrent when qBittorrent reports is_seed only on index zero', () => {
  const files = [video, ...Array.from({ length: 12 }, (_, offset) => ({
    index: offset + 1, name: `Show/episode-${offset + 2}.mkv`,
    size: 12345, progress: 1, priority: 1,
  }))];
  const result = evaluateCompletion({ torrent, files, expected });
  assert.equal(result.state, 'complete');
  assert.equal(result.files.length, 13);
});

test('holds a multi-file torrent if the first seeding flag is missing or another is false', () => {
  const second = { index: 1, name: 'Show/episode-2.mkv',
    size: 12345, progress: 1, priority: 1 };
  assert.deepEqual(evaluateCompletion({ torrent, files: [
    { ...video, is_seed: undefined }, second], expected }),
  { state: 'held', reason: 'incomplete' });
  assert.deepEqual(evaluateCompletion({ torrent, files: [
    video, { ...second, is_seed: false }], expected }),
  { state: 'held', reason: 'incomplete' });
});

test('excluded executables and unsafe names still hold at completion', () => {
  for (const name of ['Show/run.exe', '../escape.txt', 'Show/bad\u202ename.nfo']) {
    assert.deepEqual(evaluateCompletion({ torrent, files: [video,
      { index: 1, name, size: 10, progress: 0, priority: 0, is_seed: false }], expected }),
    { state: 'held', reason: 'unsafe_file' });
  }
});

test('holds incomplete torrent or selected file', () => {
  assert.deepEqual(evaluateCompletion({ torrent: { ...torrent, state: 'stalledDL', progress: 0.9, amount_left: 100 }, files: [video], expected }), {
    state: 'held', reason: 'incomplete',
  });
  assert.deepEqual(evaluateCompletion({ torrent, files: [{ ...video, progress: 0.99, is_seed: false }], expected }), {
    state: 'held', reason: 'incomplete',
  });
});

test('holds another category, save path or torrent hash', () => {
  assert.equal(evaluateCompletion({ torrent: { ...torrent, category: 'manual' }, files: [video], expected }).reason, 'wrong_torrent_owner');
  assert.equal(evaluateCompletion({ torrent: { ...torrent, save_path: '/Shoko' }, files: [video], expected }).reason, 'wrong_save_path');
  assert.equal(evaluateCompletion({ torrent: { ...torrent, hash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }, files: [video], expected }).reason, 'wrong_torrent_owner');
});

test('holds any selected executable or unexpected file', () => {
  for (const name of ['Show/setup.exe', 'Show/run.sh', '../escape.mkv', '/absolute.mkv', 'Show/episode.mkv.exe']) {
    assert.deepEqual(evaluateCompletion({ torrent, files: [video, { ...video, index: 1, name }], expected }), {
      state: 'held', reason: 'unsafe_selected_file',
    });
  }
});

test('holds while qBittorrent is checking or has no selected video', () => {
  assert.equal(evaluateCompletion({ torrent: { ...torrent, state: 'checkingUP' }, files: [video], expected }).reason, 'incomplete');
  assert.equal(evaluateCompletion({ torrent, files: [{ ...video, priority: 0 }], expected }).reason, 'no_selected_video');
});

test('does not release a pack while any selected video is unfinished', () => {
  const files = [video, { ...video, index: 1, name: 'Show/episode-2.mkv', progress: 0.8, is_seed: false }];
  assert.deepEqual(evaluateCompletion({ torrent, files, expected }), { state: 'held', reason: 'incomplete' });
});

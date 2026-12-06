import test from 'node:test';
import assert from 'node:assert/strict';
import { createStoryRelationReader } from '../src/catalogue/story-relations.mjs';

const relation = (anidbId, title, role) => ({ anidbId, title, relation: role });
const response = (items, anidbId = 6107) => ({ state: 'related_titles', anidbId, items });
const readFor = (local, archive) => createStoryRelationReader({
  readLocal: async () => local, readArchive: async () => archive,
})({ anidbId: 6107 });

test('the installed Brotherhood response admits its exact archive film and excludes the alternate series', async () => {
  const archive = response([
    relation(979, 'Fullmetal Alchemist', 'Alternative Setting'),
    relation(8090, 'The Sacred Star of Milos', 'Side Story'),
  ]);
  const result = await readFor({ state: 'held', reason: 'relation_review_required' }, archive);
  assert.deepEqual(result, { state: 'related_titles', anidbId: 6107, incomplete: true,
    items: [relation(8090, 'The Sacred Star of Milos', 'SideStory')] });
});

test('current archive side stories supplement a local list while conflicting roles stay out', async () => {
  const result = await readFor(response([
    relation(8090, 'Film', 'SideStory'),
    relation(9002, 'Other setting', 'AlternativeSetting'),
    relation(9003, 'Local OVA', 'Side-story'),
  ]), response([
    relation(9002, 'Different evidence', 'Side Story'),
    relation(9004, 'Archive ONA', 'side_story'),
    relation(8090, 'Film from the archive', 'Side Story'),
  ]));
  assert.deepEqual(result.items, [
    relation(8090, 'Film', 'SideStory'), relation(9003, 'Local OVA', 'SideStory'),
    relation(9004, 'Archive ONA', 'SideStory'),
  ]);
  assert.equal(result.incomplete, false);
});

test('an unknown title and response for a different parent cannot establish an exact related target', async () => {
  const result = await readFor(response([relation(8090, 'Film without this parent', 'SideStory')], 979),
    response([relation(9080, 'AniDB 9080', 'Side Story')]));
  assert.equal(result.state, 'related_titles');
  assert.deepEqual(result.items, []);
  assert.equal(result.incomplete, true);
});

test('only the reviewed Slime OVA treats a Sequel edge as a season extra', async () => {
  const local = response([
    relation(14526, 'Slime OAD', 'Sequel'),
    relation(14979, 'Slime Season 2', 'Sequel'),
    relation(15457, 'Slime Diaries', 'SideStory'),
    relation(17500, 'Recap', 'Summary'),
  ], 13871);
  const archive = response([relation(14526, 'Slime OAD', 'Sequel')], 13871);
  const read = createStoryRelationReader({ readLocal: async () => local, readArchive: async () => archive });
  assert.deepEqual((await read({ anidbId: 13871 })).items, [
    relation(14526, 'Slime OAD', 'SideStory'), relation(15457, 'Slime Diaries', 'SideStory'),
  ]);
  archive.items[0].relation = 'Alternative Setting';
  assert.deepEqual((await read({ anidbId: 13871 })).items, [relation(15457, 'Slime Diaries', 'SideStory')]);
});

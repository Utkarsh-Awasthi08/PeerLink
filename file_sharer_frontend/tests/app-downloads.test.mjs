import test from 'node:test';
import assert from 'node:assert/strict';
import { createLoader } from './helpers/load-ts.mjs';

const {
  APPS, CHECKSUM_ASSET, RELEASE_TAG, REPOSITORY_URL, RELEASE_API_URL,
  parseReleaseAssets, getReleaseAssets,
} = createLoader({ AbortSignal }).load('@/lib/appDownloads');

function publishedRelease() {
  return {
    tag_name: RELEASE_TAG,
    draft: false,
    assets: [...APPS.map(a => a.asset), CHECKSUM_ASSET].map(name => ({
      name,
      state: 'uploaded',
      size: 1024,
      browser_download_url: `${REPOSITORY_URL}/releases/download/${RELEASE_TAG}/${name}`,
    })),
  };
}

test('the complete pinned public release exposes exactly the three apps and checksums', () => {
  const release = publishedRelease();
  const result = parseReleaseAssets(release);
  assert.equal(Object.keys(result).length, 4);
  for (const asset of release.assets) {
    assert.equal(result[asset.name].url, asset.browser_download_url);
    assert.equal(result[asset.name].size, 1024);
  }
});

test('drafts, different tags, missing checksums and incomplete uploads never expose download links', () => {
  for (const mutate of [
    r => r.draft = true,
    r => r.tag_name = 'other',
    r => r.assets.pop(),
    r => r.assets[0].state = 'starter',
    r => r.assets[0].size = 0,
    r => r.assets.push(r.assets[0]),
    r => r.assets[0].browser_download_url = 'https://example.com/fake.dmg',
  ]) {
    const release = publishedRelease();
    mutate(release);
    assert.equal(parseReleaseAssets(release), null);
  }
  assert.equal(parseReleaseAssets(null), null);
  assert.equal(parseReleaseAssets({}), null);
});

test('only approved assets are exposed if additional release files are present', () => {
  const release = publishedRelease();
  release.assets.push({ name: 'unknown.exe', state: 'uploaded', size: 5 });
  assert.equal(Object.keys(parseReleaseAssets(release)).length, 4);
});

test('release lookup is bounded, cached, and gracefully handles network and HTTP failures', async () => {
  const result = await getReleaseAssets(async (url, options) => {
    assert.equal(url, RELEASE_API_URL);
    assert.equal(options.next.revalidate, 300);
    assert.ok(options.signal instanceof AbortSignal);
    return { ok: true, json: async () => publishedRelease() };
  });
  assert.ok(result);
  assert.equal(await getReleaseAssets(async () => ({ok:false})), null);
  assert.equal(await getReleaseAssets(async () => { throw new Error('offline'); }), null);
  assert.equal(await getReleaseAssets(async () => ({ok:true,json:async () => { throw new Error('bad response'); }})), null);
});

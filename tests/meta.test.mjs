// Extraction and grouping tests for Instagram / Threads / Facebook. Usage: node --test tests/meta.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/lib/meta-extract.js';
import { decodeEfg, tagInfo, itemFromPost, variantsFromNetwork, permalinkFor, metaTitle, metaBaseName, downloadedKeys, isMetaCdnUrl, metaKindLabel } from '../extension/lib/meta.js';
import { installI18n } from './i18n-shim.mjs';

installI18n('it');

const X = globalThis.__mdMetaExtract;

const CDN = 'https://scontent.cdninstagram.com/o1/v/t16/f2/m86';
const A_ASSET = '1791234567890123456'; // above 2^53: must stay exact

function mpd(videoUrl, audioUrl) {
  const esc = (u) => u.replace(/&/g, '&amp;');
  return `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT0H0M12.000S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
 <Period duration="PT0H0M12.000S">
  <AdaptationSet segmentAlignment="true" maxWidth="1080" maxHeight="1920" lang="und" subsegmentAlignment="true">
   <Representation id="1v" mimeType="video/mp4" codecs="avc1.640028" width="1080" height="1920" frameRate="30" bandwidth="2500000" FBQualityLabel="1080p">
    <BaseURL>${esc(videoUrl)}</BaseURL>
    <SegmentBase indexRangeExact="true" indexRange="800-911"><Initialization range="0-799"/></SegmentBase>
   </Representation>
   <Representation id="2v" mimeType="video/mp4" codecs="avc1.64001f" width="720" height="1280" frameRate="30" bandwidth="1200000">
    <BaseURL>${esc(videoUrl.replace('A_v1080', 'A_v720'))}</BaseURL>
    <SegmentBase indexRange="800-911"><Initialization range="0-799"/></SegmentBase>
   </Representation>
  </AdaptationSet>
  <AdaptationSet lang="und">
   <Representation id="1a" mimeType="audio/mp4" codecs="mp4a.40.5" audioSamplingRate="44100" bandwidth="64000">
    <BaseURL>${esc(audioUrl)}</BaseURL>
    <SegmentBase indexRange="700-811"><Initialization range="0-699"/></SegmentBase>
   </Representation>
  </AdaptationSet>
 </Period>
</MPD>`;
}

// URL with a 19-digit numeric xpv_asset_id, hand-written into the JSON
function cdn(name, tag, asset = A_ASSET) {
  const json = `{"vencode_tag":"${tag}","xpv_asset_id":${asset},"duration_s":12,"urlgen_source":"www"}`;
  return `${CDN}/${name}.mp4?efg=${encodeURIComponent(Buffer.from(json).toString('base64'))}&_nc_ht=x&oh=00_AbC&oe=6800ABCD`;
}

const REEL_A = {
  pk: '3300000000000000001', id: '3300000000000000001_42', code: 'DAbCdEfGhIj', product_type: 'clips',
  taken_at: 1733300000, has_audio: true, video_duration: 12.0, original_width: 1080, original_height: 1920,
  user: { username: 'user_a', full_name: 'User A' },
  caption: { text: 'Sunset over the lake 🌅\n#nature #lake' },
  image_versions2: { candidates: [
    { url: 'https://scontent.cdninstagram.com/v/t51/coverA_1080.jpg', width: 1080, height: 1920 },
    { url: 'https://scontent.cdninstagram.com/v/t51/coverA_320.jpg', width: 320, height: 568 },
    { url: 'https://scontent.cdninstagram.com/v/t51/coverA_150.jpg', width: 150, height: 266 },
  ] },
  video_versions: [
    { type: 101, width: 720, height: 1280, url: cdn('A_prog720', 'vts_vod_urlgen.clips.c2.720.baseline') },
    { type: 102, width: 720, height: 1280, url: cdn('A_prog720', 'vts_vod_urlgen.clips.c2.720.baseline') },
  ],
  video_dash_manifest: mpd(cdn('A_v1080', 'xpv_progressive.INSTAGRAM.CLIPS.C3.1080.dash_baseline_1_v1'), cdn('A_audio', 'dash_ln_heaac_vbr3_audio')),
};

const CAROUSEL = {
  pk: '3300000000000000009', code: 'CaRoUsEl123', product_type: 'carousel_container',
  user: { username: 'user_c' }, caption: { text: 'Mountain trip' },
  carousel_media: [
    { pk: '901', image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/foto.jpg', width: 1080, height: 1080 }] } },
    { pk: '902', video_duration: 5, video_versions: [{ width: 640, height: 640, url: cdn('car_v', 'vts_vod_urlgen.feed.c2.640.baseline', '1790000000000000902') }] },
  ],
};

test('efg: exact 19-digit asset, tag and duration', () => {
  const e = decodeEfg(REEL_A.video_versions[0].url);
  assert.equal(e.assetId, A_ASSET);
  assert.equal(e.tag, 'vts_vod_urlgen.clips.c2.720.baseline');
  assert.equal(e.duration, 12);
  assert.equal(decodeEfg('https://x.fbcdn.net/v.mp4?oh=1'), null);
  assert.ok(isMetaCdnUrl('https://instagram.fmxp6-1.fna.fbcdn.net/o1/v.mp4'));
  assert.ok(!isMetaCdnUrl('https://www.instagram.com/'));
});

test('vencode_tag: audio, DASH or single file, quality', () => {
  assert.deepEqual(tagInfo('dash_ln_heaac_vbr3_audio'), { audio: true, dash: false, muxed: false, quality: 0, codec: 'AAC' });
  const v = tagInfo('xpv_progressive.INSTAGRAM.CLIPS.C3.1080.dash_baseline_1_v1');
  assert.ok(v.dash && !v.muxed && v.quality === 1080);
  assert.equal(tagInfo('xpv_progressive.INSTAGRAM.CLIPS.C3.720.dash_r2evevp9-r1gen2_q70').codec, 'VP9');
  assert.ok(tagInfo('vts_vod_urlgen.clips.c2.720.baseline').muxed);
});

test('Instagram GraphQL (multiple lines, carousel) and embedded data (__bbox)', () => {
  const graphql = JSON.stringify({ data: { xdt_api__v1__clips__home__connection_v2: { edges: [{ node: { media: REEL_A } }, { node: { media: CAROUSEL } }] } } });
  const text = `${graphql}\r\n${JSON.stringify({ label: 'defer', data: { other: 1 } })}`;
  const posts = X.extractFromText(text, 'instagram');
  assert.equal(posts.length, 2);
  const a = posts.find((p) => p.code === 'DAbCdEfGhIj');
  assert.equal(a.author, 'user_a');
  assert.equal(a.id, '3300000000000000001');
  assert.equal(a.thumb, 'https://scontent.cdninstagram.com/v/t51/coverA_320.jpg');
  assert.equal(a.versions.length, 2);
  assert.equal(a.dash.length, 1);
  const car = posts.find((p) => p.code === 'CaRoUsEl123');
  assert.equal(car.index, 1);
  assert.equal(car.caption, 'Mountain trip');

  const ssr = JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [['RelayPrefetchedStreamCache', 'next', [], ['adp_x', { __bbox: { complete: true, result: { data: { xdt_api__v1__media__shortcode__web_info: { items: [REEL_A] } } } } }]]] } }]]] });
  const fromSsr = X.extractFromText(ssr, 'instagram');
  assert.equal(fromSsr.length, 1);
  assert.equal(fromSsr[0].code, 'DAbCdEfGhIj');
  assert.equal(X.extractFromText('{"data":{"user":{"username":"x"}}}', 'instagram').length, 0);
});

test('Facebook: legacy fields, encoded manifest, reel with owner', () => {
  const dash = encodeURIComponent(mpd(cdn('F_v', 'xpv_progressive.FACEBOOK.C3.720.dash_baseline_1_v1', '1790000000000000555'), cdn('F_a', 'dash_ln_heaac_vbr3_audio', '1790000000000000555')));
  const line1 = JSON.stringify({ data: { node: { creation_story: { short_form_video_context: { video_owner: { name: 'Test Page' }, playback_video: {
    videoId: '1234567890123', id: '1234567890123', playable_duration_in_ms: 12000,
    videoDeliveryLegacyFields: { browser_native_hd_url: 'https://video.fxyz1-1.fna.fbcdn.net/v/hd.mp4?efg=x', browser_native_sd_url: 'https://video.fxyz1-1.fna.fbcdn.net/v/sd.mp4', dash_manifest: dash },
    preferred_thumbnail: { image: { uri: 'https://scontent.fbcdn.net/thumb.jpg' } },
  } }, message: { text: 'What a nice video!' } } } } });
  const posts = X.extractFromText(`for (;;);${line1}`, 'facebook');
  assert.equal(posts.length, 1);
  const p = posts[0];
  assert.equal(p.id, '1234567890123');
  assert.equal(p.author, 'Test Page');
  assert.equal(p.caption, 'What a nice video!');
  assert.equal(p.product, 'reel');
  assert.equal(p.versions.length, 2);
  assert.equal(p.dash.length, 1);
  assert.equal(permalinkFor(p), 'https://www.facebook.com/reel/1234567890123');
});

test('Item from post: sorted variants, paired audio, assets and permalink', () => {
  const [post] = X.extractFromText(JSON.stringify({ items: [REEL_A] }), 'instagram');
  const item = itemFromPost(post);
  assert.equal(item.permalink, 'https://www.instagram.com/reel/DAbCdEfGhIj/');
  assert.equal(item.title, 'Sunset over the lake 🌅');
  assert.deepEqual(item.assetIds, [A_ASSET]);
  // The 720p single file duplicates the manifest's 720p: it is not offered
  assert.deepEqual(item.variants.map((v) => v.label), ['1080p', '720p', 'Solo audio']);
  assert.ok(item.variants[0].videoUrl.includes('A_v1080') && item.variants[0].audioUrl.includes('A_audio'));
  const onlyProg = itemFromPost({ ...post, dash: [] });
  assert.deepEqual(onlyProg.variants.map((v) => [v.label, !!v.muxed]), [['720p', true]]);
  assert.ok(onlyProg.variants[0].url.includes('A_prog720'));
  assert.equal(item.variants[0].size, Math.round(((2500000 + 64000) * 12) / 8));
  assert.ok(item.paths.includes('/o1/v/t16/f2/m86/A_v1080.mp4'));
  assert.equal(metaBaseName(item), '@user_a - Sunset over the lake 🌅 (DAbCdEfGhIj)');
  assert.deepEqual(downloadedKeys({ ...item, index: null }), [`meta:instagram:${post.id}:`, `meta:a:${A_ASSET}`]);
  assert.equal(metaTitle({ ...post, caption: '' }), 'Reel di @user_a');
  assert.equal(item.metaKind, 'reel');
  // In English (and in languages without a translation) labels and titles are in English
  installI18n('ja');
  assert.equal(metaTitle({ ...post, caption: '' }), 'Reel by @user_a');
  assert.deepEqual(itemFromPost(post).variants.map((v) => v.label), ['1080p', '720p', 'Audio only']);
  assert.equal(metaKindLabel('carousel'), 'Carousel');
  installI18n('it');
});

test('Network-only item: video + audio merged, quality from the tag', () => {
  const vs = variantsFromNetwork({
    videos: {
      t1: { key: 'k1', url: 'https://c/v720.mp4', size: 0, quality: 720, codec: 'H.264' },
      t2: { key: 'k2', url: 'https://c/v480.mp4', size: 0, quality: 480, codec: 'H.264' },
    },
    audio: { url: 'https://c/a.mp4', size: 0 },
  });
  assert.deepEqual(vs.map((v) => v.label), ['720p', '480p', 'Solo audio']);
  assert.equal(vs[0].audioUrl, 'https://c/a.mp4');
  assert.ok(!vs[0].muxed);
});

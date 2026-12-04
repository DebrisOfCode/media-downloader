// Unit tests for the parsers and helper functions. Usage: node --test tests/unit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeFilename, buildDownloadPath, normalizeMediaUrl, extOf, qualityLabel, codecName, isAudioOnlyCodecs, formatBytes } from '../extension/lib/util.js';
import { classifyResponse, sizeFromHeaders, dispositionFilename } from '../extension/lib/detect.js';
import { parseM3U8, pickBestVariant, pickRendition } from '../extension/lib/hls.js';
import { parseMPD, getSegmentPlan, fillTemplate, parseISODuration, pickAudioFor } from '../extension/lib/dash.js';
import { parseXML, child } from '../extension/lib/xml.js';
import { installI18n } from './i18n-shim.mjs';

installI18n('en');

test('sanitizeFilename: characters forbidden by chrome.downloads', () => {
  assert.equal(sanitizeFilename('Video: The "Best" <one>?'), 'Video - The Best one');
  assert.equal(sanitizeFilename('a/b\\c|d'), 'a-b-c-d');
  assert.equal(sanitizeFilename('~tilde~'), 'tilde');
  assert.equal(sanitizeFilename('  ...name...  '), 'name');
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('lpt1.txt'), '_lpt1.txt');
  assert.equal(sanitizeFilename('zero​width‮ltr'), 'zero width ltr');
  assert.equal(sanitizeFilename('new\nline\ttab'), 'new line tab');
  assert.equal(sanitizeFilename(''), 'download');
  assert.equal(sanitizeFilename('Hello 😀 world'), 'Hello 😀 world');
  const long = sanitizeFilename('😀'.repeat(200), { maxLength: 10 });
  assert.equal(Array.from(long).length, 10);
  assert.ok(!/[\uD800-\uDFFF]$/.test(long.slice(-1)) || /\p{Extended_Pictographic}/u.test(long.slice(-2)));
  assert.equal(buildDownloadPath('Video/../Web', 'Title: test', 'MP4'), 'Video/Web/Title - test.mp4');
  assert.equal(buildDownloadPath('', 'x', 'mp4'), 'x.mp4');
});

test('normalizeMediaUrl: strips bytestart/byteend without touching the signature', () => {
  assert.equal(
    normalizeMediaUrl('https://v.cdn.net/a.mp4?efg=ab%3D%3D&bytestart=0&byteend=999&oh=x%2By#t=1'),
    'https://v.cdn.net/a.mp4?efg=ab%3D%3D&oh=x%2By',
  );
  assert.equal(normalizeMediaUrl('https://x/y.mp4?a=1#frag'), 'https://x/y.mp4?a=1');
});

test('miscellaneous helpers', () => {
  assert.equal(extOf('https://x/y/video.MP4?x=1.ts'), 'mp4');
  assert.equal(qualityLabel(1920, 1080, 60), '1080p60');
  assert.equal(qualityLabel(1080, 1920, 30), '1080p');
  assert.equal(codecName('avc1.64001f,mp4a.40.2'), 'H.264 + AAC');
  assert.ok(isAudioOnlyCodecs('mp4a.40.2'));
  assert.ok(!isAudioOnlyCodecs('avc1.4d401f,mp4a.40.2'));
  assert.equal(formatBytes(1536), '1.5 KB');
  installI18n('it');
  assert.equal(formatBytes(1536), '1,5 KB'); // number format of the browser language
  installI18n('en');
});

test('classifyResponse: same logic as Video DownloadHelper', () => {
  const c = (url, mime, type = 'xmlhttprequest', disposition) => classifyResponse({ url, mime, type, disposition });
  assert.equal(c('https://x/master.m3u8', 'application/vnd.apple.mpegurl').streamType, 'hls');
  assert.equal(c('https://x/playlist', 'application/x-mpegURL; charset=utf-8').streamType, 'hls');
  assert.equal(c('https://x/manifest.mpd', 'application/dash+xml').streamType, 'dash');
  assert.equal(c('https://x/api/stream?format=m3u8', 'text/plain').streamType, 'sniff');
  assert.equal(c('https://x/seg-1.ts', 'video/mp2t'), null);
  assert.equal(c('https://x/chunk.m4s', 'video/mp4'), null);
  assert.equal(c('https://x/seg.mp4', 'video/iso.segment'), null);
  assert.deepEqual(c('https://x/a.mp4', 'video/mp4', 'media'), { streamType: 'file', kind: 'video', ext: 'mp4', mime: 'video/mp4' });
  assert.equal(c('https://x/a', 'audio/mpeg', 'media').kind, 'audio');
  assert.equal(c('https://x/a', 'audio/mpeg', 'media').ext, 'mp3');
  assert.equal(c('https://x/dl?id=3', 'application/octet-stream', 'other', 'attachment; filename="film.mkv"').ext, 'mkv');
  assert.equal(c('https://x/file.webm', 'application/octet-stream').kind, 'video');
  assert.equal(c('https://x/page.html', 'text/html'), null);
  assert.equal(c('https://x/img.jpg', 'image/jpeg', 'media'), null);
  assert.equal(c('https://x/unknown', '', 'media').kind, 'video');
});

test('headers: size and file name', () => {
  assert.equal(sizeFromHeaders({ 'content-range': 'bytes 0-1/123456', 'content-length': '2' }), 123456);
  assert.equal(sizeFromHeaders({ 'content-length': '999' }), 999);
  assert.equal(dispositionFilename(`attachment; filename*=UTF-8''Caf%C3%A9.mp4`), 'Café.mp4');
  assert.equal(dispositionFilename('inline; filename="a b.mp3"'), 'a b.mp3');
});

test('M3U8 master: variants, audio tracks, attributes with commas', () => {
  const pl = parseM3U8(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Italiano",LANGUAGE="it",DEFAULT=YES,URI="audio/it.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
360/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4500000,RESOLUTION=1920x1080,FRAME-RATE=59.940,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"
https://cdn.example.com/1080/index.m3u8?token=a,b
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="iframes.m3u8"
`, 'https://example.com/video/master.m3u8');
  assert.equal(pl.type, 'master');
  assert.equal(pl.variants.length, 2);
  assert.equal(pl.variants[0].uri, 'https://example.com/video/360/index.m3u8');
  assert.equal(pl.variants[1].codecs, 'avc1.640028,mp4a.40.2');
  assert.equal(pl.variants[1].uri, 'https://cdn.example.com/1080/index.m3u8?token=a,b');
  assert.equal(pickBestVariant(pl).height, 1080);
  const group = pl.media.filter((m) => m.groupId === 'aud');
  assert.equal(pickRendition(group, '').name, 'Italiano');
  assert.equal(pickRendition(group, 'en').uri, 'https://example.com/video/audio/en.m3u8');
});

test('M3U8 media: byte ranges, keys, maps, discontinuities, gaps, DRM', () => {
  const pl = parseM3U8(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4",BYTERANGE="700@0"
#EXT-X-KEY:METHOD=AES-128,URI="k1",IV=0x0000000000000000000000000000ABCD
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000@700
media.mp4
#EXTINF:4.0,
#EXT-X-BYTERANGE:1000
media.mp4
#EXT-X-KEY:METHOD=NONE
#EXT-X-DISCONTINUITY
#EXTINF:3.5,
other.mp4
#EXT-X-GAP
#EXTINF:4,
gap.mp4
#EXTINF:4,
last.mp4
#EXT-X-ENDLIST
`, 'https://e.com/p/index.m3u8');
  assert.equal(pl.type, 'media');
  assert.equal(pl.segments.length, 4);
  assert.deepEqual(pl.segments[0].range, { offset: 700, length: 1000 });
  assert.deepEqual(pl.segments[1].range, { offset: 1700, length: 1000 });
  assert.equal(pl.segments[0].key.iv[15], 0xcd);
  assert.equal(pl.segments[2].key, null);
  assert.equal(pl.segments[2].discSeq, 1);
  assert.equal(pl.segments[0].discSeq, 0);
  assert.deepEqual(pl.segments[0].map.range, { offset: 0, length: 700 });
  assert.equal(pl.segments[3].seq, 14);
  assert.equal(pl.duration, 15.5);
  assert.ok(!pl.live);
  assert.equal(pl.encrypted, 'AES-128');
  assert.ok(!pl.drm);
  const drm = parseM3U8('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\na.ts\n', 'https://e.com/');
  assert.ok(drm.drm && drm.live);
});

test('DASH: SegmentTemplate with $Number%05d$ and duration', () => {
  const mpd = parseMPD(`<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10.5S">
  <BaseURL>https://cdn.example.com/v/</BaseURL>
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="0" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%05d$.m4s"/>
      <Representation id="v720" bandwidth="3000000" width="1280" height="720" codecs="avc1.64001f"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="it">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/>
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`, 'https://example.com/m/manifest.mpd');
  assert.equal(mpd.duration, 10.5);
  const v = mpd.reps.find((r) => r.kind === 'video');
  const plan = getSegmentPlan(v);
  assert.equal(plan.init.url, 'https://cdn.example.com/v/v720/init.mp4');
  assert.equal(plan.segments.length, 3);
  assert.equal(plan.segments[2].url, 'https://cdn.example.com/v/v720/seg-00002.m4s');
  assert.ok(mpd.reps.find((r) => r.kind === 'audio').drm);
  assert.ok(!mpd.drm);
});

test('DASH: SegmentTimeline with r=-1, 64-bit $Time$ and the longest Period', () => {
  const mpd = parseMPD(`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1M">
  <Period id="ad" duration="PT10S"><AdaptationSet mimeType="video/mp4"><Representation id="ad" bandwidth="1" width="10" height="10"><BaseURL>ad.mp4</BaseURL></Representation></AdaptationSet></Period>
  <Period id="main" duration="PT50S">
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="10" presentationTimeOffset="90000000000000000" media="t_$Time$.m4s" initialization="init.m4s">
        <SegmentTimeline><S t="90000000000000000" d="60" r="-1"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="main" bandwidth="2000000" width="1920" height="1080"/>
    </AdaptationSet>
  </Period>
</MPD>`, 'https://e.com/x/m.mpd');
  assert.equal(mpd.reps.length, 1);
  assert.equal(mpd.reps[0].id, 'main');
  const plan = getSegmentPlan(mpd.reps[0]);
  assert.equal(plan.segments.length, 9); // ceil(50 s * 10 / 60)
  assert.equal(plan.segments[1].url, 'https://e.com/x/t_90000000000000060.m4s');
});

test('DASH: SegmentList and SegmentBase', () => {
  const mpd = parseMPD(`<MPD type="static" mediaPresentationDuration="PT6S"><Period>
  <AdaptationSet mimeType="video/mp4"><Representation id="1" bandwidth="1" width="2" height="2"><BaseURL>v.mp4</BaseURL>
    <SegmentList><Initialization range="0-99"/><SegmentURL mediaRange="100-199"/><SegmentURL mediaRange="200-299"/></SegmentList></Representation></AdaptationSet>
  <AdaptationSet mimeType="audio/mp4"><Representation id="2" bandwidth="1"><BaseURL>a.mp4</BaseURL>
    <SegmentBase indexRange="700-811"><Initialization range="0-699"/></SegmentBase></Representation></AdaptationSet>
</Period></MPD>`, 'https://e.com/d/m.mpd');
  const list = getSegmentPlan(mpd.reps[0]);
  assert.deepEqual(list.init, { url: 'https://e.com/d/v.mp4', range: { offset: 0, length: 100 } });
  assert.deepEqual(list.segments[1], { url: 'https://e.com/d/v.mp4', range: { offset: 200, length: 100 } });
  const base = getSegmentPlan(mpd.reps[1]);
  assert.deepEqual(base.segmentBase, { url: 'https://e.com/d/a.mp4', indexRange: { offset: 700, length: 112 }, initRange: { offset: 0, length: 700 } });
  assert.equal(pickAudioFor(mpd.reps[0], [mpd.reps[1]], '').id, '2');
});

test('templates and ISO 8601 durations', () => {
  assert.equal(fillTemplate('a_$RepresentationID$_$Bandwidth$_$Number%03d$_$$.m4s', { RepresentationID: 'v1', Bandwidth: 500, Number: 7 }), 'a_v1_500_007_$.m4s');
  assert.equal(fillTemplate('$Time%x$', { Time: 255n }), 'ff');
  assert.equal(parseISODuration('PT1H2M3.5S'), 3723.5);
  assert.equal(parseISODuration('P1DT1S'), 86401);
});

test('XML parser: entities, CDATA, comments, namespaces', () => {
  const root = parseXML('<?xml version="1.0"?><!-- c --><a:Root xmlns:a="x" a:k="1 &amp; 2"><B>x &lt; y</B><C><![CDATA[<raw>]]></C><D/></a:Root>');
  assert.equal(root.local, 'Root');
  assert.equal(root.attrs.k, '1 & 2');
  assert.equal(child(root, 'B').text, 'x < y');
  assert.equal(child(root, 'C').text, '<raw>');
  assert.ok(child(root, 'D'));
});

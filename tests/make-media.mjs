// Genera con ffmpeg i flussi di prova (HLS, DASH, cifrati, live, immagini) usati dai test.
// Uso: node tests/make-media.mjs <cartella-media>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { iterBoxes } from '../extension/lib/mp4-reader.js';

const dir = path.resolve(process.argv[2] || 'test-media');
fs.mkdirSync(dir, { recursive: true });
process.chdir(dir);

const ff = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
const mk = (d) => fs.mkdirSync(d, { recursive: true });
const hasEncoder = (name) => spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout.includes(` ${name} `);

console.log('Sorgenti…');
ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '12',
  '-c:v', 'libx264', '-profile:v', 'high', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', 'src.mp4');
ff('-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-t', '6',
  '-c:v', 'libx264', '-profile:v', 'high', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', 'src2.mp4');

const hls = ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod'];
console.log('HLS…');
mk('hls_ts'); ff('-i', 'src.mp4', '-c', 'copy', ...hls, '-hls_segment_filename', 'hls_ts/seg%03d.ts', 'hls_ts/index.m3u8');
mk('hls_fmp4'); ff('-i', 'src.mp4', '-c', 'copy', ...hls, '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'hls_fmp4/seg%03d.m4s', 'hls_fmp4/index.m3u8');
mk('hls_alt'); ff('-i', 'src.mp4', '-map', '0:v', '-map', '0:a', '-c', 'copy', ...hls, '-master_pl_name', 'master.m3u8',
  '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', '-hls_segment_filename', 'hls_alt/%v_seg%03d.ts', 'hls_alt/%v.m3u8');
mk('hls_alt_fmp4'); ff('-i', 'src.mp4', '-map', '0:v', '-map', '0:a', '-c', 'copy', ...hls, '-hls_segment_type', 'fmp4', '-master_pl_name', 'master.m3u8',
  '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'hls_alt_fmp4/%v_seg%03d.m4s', 'hls_alt_fmp4/%v.m3u8');
mk('hls_aes');
fs.writeFileSync('hls_aes/key.bin', '0123456789abcdef');
fs.writeFileSync('keyinfo.txt', 'key.bin\nhls_aes/key.bin\n000102030405060708090a0b0c0d0e0f\n');
ff('-i', 'src.mp4', '-c', 'copy', ...hls, '-hls_key_info_file', 'keyinfo.txt', '-hls_segment_filename', 'hls_aes/seg%03d.ts', 'hls_aes/index.m3u8');
mk('hls_single'); ff('-i', 'src.mp4', '-c', 'copy', ...hls, '-hls_flags', 'single_file', 'hls_single/index.m3u8');
mk('hls_mp3');
if (hasEncoder('libmp3lame')) ff('-i', 'src.mp4', '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', ...hls, '-hls_segment_filename', 'hls_mp3/seg%03d.ts', 'hls_mp3/index.m3u8');
mk('hls_hevc');
if (hasEncoder('libx265')) ff('-i', 'src.mp4', '-t', '4', '-c:v', 'libx265', '-x265-params', 'log-level=error', '-c:a', 'copy', ...hls, '-hls_segment_filename', 'hls_hevc/seg%03d.ts', 'hls_hevc/index.m3u8');

console.log('Pubblicità con discontinuità…');
mk('hls_ad'); ff('-i', 'src2.mp4', '-c', 'copy', '-output_ts_offset', '500', ...hls, '-hls_segment_filename', 'hls_ad/ad%03d.ts', 'hls_ad/index.m3u8');
const seg = (p) => `#EXTINF:2.0,\n${p}\n`;
fs.writeFileSync('hls_disc.m3u8', `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n${
  [0, 1, 2].map((i) => seg(`hls_ts/seg00${i}.ts`)).join('')}#EXT-X-DISCONTINUITY\n${
  [0, 1, 2].map((i) => seg(`hls_ad/ad00${i}.ts`)).join('')}#EXT-X-DISCONTINUITY\n${
  [3, 4, 5].map((i) => seg(`hls_ts/seg00${i}.ts`)).join('')}#EXT-X-ENDLIST\n`);

console.log('DASH…');
const dash = ['-f', 'dash', '-seg_duration', '2'];
mk('dash'); ff('-i', 'src.mp4', '-map', '0:v', '-map', '0:a', '-c', 'copy', ...dash, '-use_template', '1', '-use_timeline', '1', 'dash/manifest.mpd');
mk('dash_single'); ff('-i', 'src.mp4', '-map', '0:v', '-map', '0:a', '-c', 'copy', ...dash, '-single_file', '1', 'dash_single/manifest.mpd');
mk('dash_sb');
const frag = ['-movflags', '+frag_keyframe+empty_moov+default_base_moof+global_sidx'];
ff('-i', 'src.mp4', '-map', '0:v', '-c', 'copy', ...frag, 'dash_sb/video.mp4');
ff('-i', 'src.mp4', '-map', '0:a', '-c', 'copy', ...frag, '-frag_duration', '2000000', 'dash_sb/audio.mp4');
const ranges = (file) => {
  const u8 = new Uint8Array(fs.readFileSync(file));
  const boxes = [...iterBoxes(u8)];
  const sidx = boxes.find((b) => b.type === 'sidx');
  return { init: `0-${sidx.start - 1}`, index: `${sidx.start}-${sidx.end - 1}` };
};
const v = ranges('dash_sb/video.mp4');
const a = ranges('dash_sb/audio.mp4');
fs.writeFileSync('dash_sb/manifest.mpd', `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v1" codecs="avc1.64001e" bandwidth="800000" width="640" height="360" frameRate="30">
        <BaseURL>video.mp4</BaseURL>
        <SegmentBase indexRange="${v.index}"><Initialization range="${v.init}"/></SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio" lang="it">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <Representation id="a1" codecs="mp4a.40.2" bandwidth="128000" audioSamplingRate="48000">
        <BaseURL>audio.mp4</BaseURL>
        <SegmentBase indexRange="${a.index}"><Initialization range="${a.init}"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`);

console.log('File separati da unire (come i reel)…');
mk('merge');
ff('-i', 'src.mp4', '-an', '-c:v', 'copy', '-movflags', '+faststart', 'merge/video_prog.mp4');
ff('-i', 'src.mp4', '-vn', '-c:a', 'copy', '-movflags', '+faststart', 'merge/audio_prog.mp4');
ff('-i', 'src.mp4', '-an', '-c:v', 'copy', 'merge/video_moovend.mp4');

console.log('Immagini e pagina di prova…');
mk('img');
ff('-f', 'lavfi', '-i', 'testsrc2=size=1200x800', '-frames:v', '1', 'img/big.jpg');
ff('-f', 'lavfi', '-i', 'color=c=red:size=32x32', '-frames:v', '1', 'img/small.png');
ff('-f', 'lavfi', '-i', 'testsrc=size=150x100', '-frames:v', '1', 'img/thumb.jpg');
ff('-f', 'lavfi', '-i', 'testsrc=size=1600x1000', '-frames:v', '1', 'img/full.jpg');
ff('-f', 'lavfi', '-i', 'smptebars=size=600x400', '-frames:v', '1', 'img/bg.jpg');
ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360', '-frames:v', '1', 'img/poster.jpg');
mk('test');
fs.writeFileSync('test/page.html', `<!doctype html>
<html lang="it">
<head>
  <meta charset="utf-8">
  <title>Pagina di prova – Media Downloader</title>
  <meta property="og:image" content="/img/poster.jpg">
</head>
<body>
  <h1>Pagina di prova</h1>
  <video id="v" src="/src.mp4" poster="/img/poster.jpg" controls muted preload="metadata" width="320"></video>
  <p><img src="/img/big.jpg" alt="Immagine grande" width="300"> <img src="/img/small.png" alt="Icona"></p>
  <p><a href="/img/full.jpg"><img src="/img/thumb.jpg" alt="Miniatura"></a></p>
  <div style="width:300px;height:200px;background-image:url('/img/bg.jpg');background-size:cover"></div>
  <script>
    // Simula i player in streaming (hls.js / dash.js scaricano i manifest via XHR/fetch)
    fetch('/hls_alt/master.m3u8');
    fetch('/dash/manifest.mpd');
    fetch('/protected/hls_ts/index.m3u8'); // il server lo concede solo con il Referer di questa pagina
    window.playerConfig = {"sources":[{"file":"http:\\/\\/localhost:8765\\/missing-video.mp4"}]};
  </script>
</body>
</html>
`);
console.log(`Fatto: ${dir}`);

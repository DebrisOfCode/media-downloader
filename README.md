# Media Downloader

A browser extension for **Microsoft Edge** that detects **video, audio and images** on web pages and
saves them to your **Downloads** folder. It is built and tested on Edge and should work in other
Chromium-based browsers (Chrome 116+) as well.

Every media item is listed **before** you press “Download”, with all the qualities the site offers:
direct files, **HLS** and **DASH** streams (converted to a regular MP4), live streams you can record,
and reels from Instagram, Threads and Facebook grouped into a single, recognizable row.

No companion app, no native binaries, no external services: everything runs inside the browser.

## Features

- **Network detection**: audio/video files recognized by MIME type or extension (the full size is
  read even from `206` range requests), HLS (`.m3u8`, `mpegurl`) and DASH (`.mpd`, `dash+xml`)
  manifests, even without an extension (the content is checked).
- **Every quality**: all HLS variants (resolution, fps, bitrate, codecs) and alternate audio tracks;
  every DASH representation paired with the best audio (preferred language first), plus audio-only
  tracks. DRM-protected content is recognized and flagged.
- **Page scanning** (also iframes and shadow DOM): `<video>`/`<audio>`/`<source>` with quality labels,
  `og:video`, JSON-LD `VideoObject`, links to media files, player `data-*` attributes and media URLs
  in inline scripts (verified before being shown).
- **Images**: `<img>` (largest `srcset` candidate), `<picture>`, lazy-loaded images, CSS backgrounds,
  links to images (galleries), video posters and `og:image`. Filters by size and type, bulk download
  into a subfolder named after the page. Click a thumbnail to select it (outlined); each one has a **View** button (bottom left), which opens the
  image at full size with its details (click or mouse wheel to zoom in up to 8×, then clicks zoom back out; drag to move, arrow keys to browse, Esc or
  **Back** to close), and a download button (bottom right).
- **Instagram, Threads and Facebook**: the separate requests of a reel (video in several qualities +
  audio, downloaded in chunks) become **one row per reel**, with caption, @author, cover and a link to
  the post. A reel already listed is never offered again in a new row, the reel you are watching is
  marked **“Now playing”** and moved to the top, and reels you already downloaded are marked
  **“✓ Downloaded”** (remembered across page reloads). Video and audio are merged into a single MP4
  named `@author - caption (post code) (1080p).mp4`.
- **Previews**: each card shows the media's cover or a **real frame**, extracted by downloading only
  the beginning of the file or the first segment of the stream (only for the cards on screen).
- **Header replay**: the headers of the original request (Referer, Origin, Cookie, Authorization…)
  are replayed during the download with `declarativeNetRequest` rules, so sites that block direct
  access still work.
- **Context menu**: right-click an image, a video or a link to a media file → *Download with Media Downloader*.
- **Languages**: English, Italian, Spanish, French and German. Any other browser language falls back
  to English.

## Downloads

- **Direct files** go through the browser's download manager (pause/resume and progress included).
- **HLS**: segments are downloaded in parallel, decrypted when protected with AES-128 and converted
  from MPEG-TS to **MP4** (H.264 + AAC/MP3), merging the separate audio track automatically.
  Byte ranges, fMP4/CMAF, packed audio and ad breaks (`EXT-X-DISCONTINUITY`) are handled without gaps
  in the timeline. Codecs that can't be converted (e.g. HEVC in TS) are saved as the original `.ts` stream.
- **Live HLS**: press **Record**, then **Stop and save** in the Downloads tab.
- **DASH**: SegmentTemplate (with or without timeline), SegmentList and SegmentBase (`sidx` index);
  video and audio are merged into one MP4 (WebM tracks are saved as separate files).
- **Separate video + audio files** (e.g. reels) are merged into one MP4, whether they are fragmented or not.

Files are named after the page title (or the original file name, see the settings) plus the quality,
e.g. `Video title (1080p).mp4`.

What is **ignored** by default: streaming segments (`.ts`, `.m4s`…), files under 500 KB (configurable),
small files coming from pages that already use HLS/DASH, numbered sequences of fragments and the
domains in the ignore list (ads, and `googlevideo.com`: YouTube is not supported).

## Installation

1. Download this repository (green **Code** button → *Download ZIP*, then extract it) or clone it.
2. Open `edge://extensions` (in Chrome: `chrome://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and select the `extension` folder of this project.
5. (Optional) Pin **Media Downloader** to the toolbar from the extensions menu.

After updating the files, press **Reload** on the extension's card in `edge://extensions`.

## Usage

Open a page, start the video (streams are detected when the player loads them) and click the
extension icon. The badge shows how many media items were found. Pick a quality and press
**Download**; progress is shown in the **Downloads** tab of the popup. Settings (download subfolder,
file names, minimum sizes, preferred audio language, HLS output format, parallel segments, ignore list)
are in the extension's options page.

## Limitations

- **DRM**-protected content (Widevine/PlayReady/FairPlay, SAMPLE-AES) can't be downloaded and is
  shown with a “DRM” badge. The extension does not try to circumvent DRM.
- **YouTube** is not supported.
- Sites that use proprietary formats instead of HLS/DASH/regular files may not be detected.
- On Instagram/Facebook, captions and covers come from the site's internal data: if Meta changes it,
  reels remain downloadable (grouped from the network requests, with a preview) but without captions
  until the format is updated.
- **DASH** live streams can't be recorded (HLS live streams can).
- Streams are detected when the player loads them: if the list is empty, start playback.

## Privacy

Media Downloader collects nothing and sends nothing anywhere: no analytics, no accounts, no remote
servers. Network requests go only to the sites you visit, to read the media you choose to preview or
download. Settings and the list of already-downloaded items stay in the browser's extension storage.

Why it needs its permissions:

| Permission | Used for |
|---|---|
| `webRequest`, host access to all sites | Seeing which media files, playlists and manifests a page loads |
| `declarativeNetRequestWithHostAccess` | Replaying the page's headers (Referer, cookies…) while downloading |
| `downloads` | Saving files to the Downloads folder |
| `scripting` | Scanning the page for media and images when you open the popup |
| `offscreen` | Running the HLS/DASH engine and creating the final file |
| `storage` | Settings and the “already downloaded” list |
| `webNavigation`, `contextMenus` | Clearing the list on navigation; the right-click menu |

## Translations

Texts live in `extension/_locales/<language>/messages.json` and are loaded with `chrome.i18n`; English
(`en`) is the default and the fallback for missing languages and missing strings.

To add a language, copy `extension/_locales/en/messages.json` to `extension/_locales/<code>/messages.json`
(for example `pt_BR`), translate the `message` values and keep the placeholders (`$1`, `$2`) and any
`<code>` tags. `npm run test:unit` checks that every language has the same keys and placeholders as
English, and `npm run test:e2e-i18n` loads the extension in Edge with several interface languages.

## Project structure

```
extension/              ← the folder to load in the browser
  manifest.json
  _locales/             translations (en, it, es, fr, de)
  background.js         service worker: network detection, items, downloads, header rules
  content.js            page scanning (video, audio, images)
  offscreen.*           HLS/DASH download engine (offscreen document)
  popup.*               user interface
  options.*             settings
  sites/meta-main.js    Instagram/Threads/Facebook: reads the site's API responses (page context)
  sites/meta-bridge.js  extracts the posts with video and reports the reel being watched
  lib/
    i18n.js             translation helpers (chrome.i18n, with keys for the offscreen engine)
    meta.js, meta-extract.js  reel grouping, captions, authors, covers
    preview.js          previews (a real frame from the beginning of the video)
    detect.js           classification of network responses
    hls.js, dash.js     M3U8 and MPD parsers (+ xml.js)
    ts-demux.js         MPEG-TS demuxer (H.264, AAC, MP3)
    mp4-reader.js       MP4/fMP4 reader (init, moof/mdat, sidx, sample tables)
    mp4-writer.js       MP4 muxer (audio/video merge, moov at the start)
    engine.js           segment downloads, AES-128, live recording, conversion
tests/                  automated tests (Node + ffmpeg + Edge)
tools/make-icons.mjs    icon generator
```

## Development

Requirements: **Node.js 22+** and `ffmpeg`/`ffprobe` in the `PATH`. The end-to-end tests also need
**Microsoft Edge** (set `EDGE_PATH` if it is not in the default Windows location) and `openssl`
for the Instagram test. There are no npm dependencies.

```
npm run test:unit       # parsers, classification, file names, Instagram grouping, translations
npm run test:media      # generates the test streams in test-media/ (HLS, DASH, AES, live…)
npm run test:engine     # downloads and converts every stream, checks the files with ffprobe
npm run test:e2e        # loads the extension in headless Edge (temporary profile) and tests the whole flow
npm run test:e2e-meta   # simulated Instagram over local HTTPS: one row per reel, downloads
npm run test:e2e-i18n   # the interface in several languages, with English as the fallback
```

Contributions are welcome.

## Acknowledgements

- The detection behaviour is modeled on [Video DownloadHelper](https://www.downloadhelper.net/)
  (an independent implementation that contains none of its code).
- Instagram and Facebook field names were cross-checked with the extractors of
  [yt-dlp](https://github.com/yt-dlp/yt-dlp).

This project is not affiliated with Microsoft, Google, Meta or Video DownloadHelper.

## Disclaimer

Only download content you have the right to download, and respect copyright and the terms of service
of the websites you visit. The software is provided “as is”, without warranty of any kind.

## License

[MIT](LICENSE) © 2026 DebrisOfCode

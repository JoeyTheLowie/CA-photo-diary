// Turns uploads in inbox/ into web-ready photos and rebuilds data/diary.json.
//
//   inbox/<anything>.jpg            a photo (JPEG, PNG, WebP or TIFF)
//   inbox/<anything>.json           optional sidecar: {"caption", "size": "normal|big|header", "stop", "taken": "2026-12-01T23:41", "exif"}
//   inbox/<stop-id>/<anything>.jpg  a subfolder named after a stop forces that stop
//   layouts/<stop-id>.json          a location's page, made on the post page (compiled into diary.layouts)
//   trash/<hash>                    remove that photo
//   inbox/<anything>.mp4|mov|m4v|webm  a video clip: becomes img/<id>.mp4 (H.264, up to 1080 px on the short side, with sound) plus a poster image like any photo
//
// For every photo: rotate upright, strip all metadata (GPS included), write AVIF at 640/1280/2048 px wide,
// a 2048 px JPEG fallback and a tiny blurred placeholder, then remove it from inbox/.
// Photos are placed at a stop by the date they were taken, using data/trip.json.
// To hide a photo later, delete its entry from data/diary.json; its image files are cleaned up on the next run.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import exifr from 'exifr';
import {execFileSync} from 'node:child_process';
import os from 'node:os';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const INBOX = path.join(ROOT, 'inbox'), NOTES = path.join(ROOT, 'notes'), IMG = path.join(ROOT, 'img');
const DIARY = path.join(ROOT, 'data', 'diary.json');
const WIDTHS = [640, 1280, 2048];
const IMAGE = /\.(jpe?g|png|webp|tiff?)$/i;
const VIDEO = /\.(mp4|mov|m4v|webm)$/i;

const trip = JSON.parse(await fs.readFile(path.join(ROOT, 'data', 'trip.json'), 'utf8'));
const stopIds = new Set(trip.stops.map(s => s.id));
let diary = {photos: [], notes: []};
try { diary = JSON.parse(await fs.readFile(DIARY, 'utf8')); } catch {}
diary.photos ||= [];

function stopFor(date) {
  const S = trip.stops;
  const hit = S.find(s => s.from <= date && date < s.to);
  if (hit) return hit.id;
  if (date < S[0].from) return S[0].id;
  let prev = S[0];
  for (const s of S) if (s.from <= date) prev = s;
  return prev.id;
}

const fmtShutter = t => t >= 1 ? `${+t.toFixed(1)} s` : `1/${Math.round(1 / t)} s`;
function exifLine(x) {
  if (!x) return '';
  return [x.FocalLength && `${Math.round(x.FocalLength)} mm`, x.FNumber && `f/${+x.FNumber.toFixed(1)}`,
    x.ExposureTime && fmtShutter(x.ExposureTime), x.ISO && `ISO ${x.ISO}`].filter(Boolean).join(' · ');
}

async function walk(dir) {
  let out = [];
  for (const e of await fs.readdir(dir, {withFileTypes: true}).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(await walk(p));
    else out.push(p);
  }
  return out;
}

const files = (await walk(INBOX)).filter(f => IMAGE.test(f) || VIDEO.test(f));
const skipped = (await walk(INBOX)).filter(f => /\.(heic|heif|arw|dng)$/i.test(f));
for (const f of skipped) console.warn(`! ${path.relative(ROOT, f)}: this format can't be processed. Export it as JPEG and upload again.`);
await fs.mkdir(IMG, {recursive: true});
const known = new Set(diary.photos.map(p => p.hash));
let added = 0;

for (const file of files) {
  const rel = path.relative(INBOX, file);
  const buf = await fs.readFile(file);
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 8);
  const sidecarPath = file.replace(/\.[^.]+$/, '.json');
  let side = {};
  try { side = JSON.parse(await fs.readFile(sidecarPath, 'utf8')); } catch {}
  const done = async () => { await fs.rm(file, {force: true}); await fs.rm(sidecarPath, {force: true}); };
  if (known.has(hash)) { console.log(`= ${rel}: already in the diary`); await done(); continue; }

  let vid = null;   /* a video: encode it for the web, then treat its first good frame as the photo */
  if (VIDEO.test(file)) {
    try {
      const tmp = path.join(os.tmpdir(), `v-${hash}`), poster = tmp + '.png';
      execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', file, '-t', '60', '-map', '0:v:0', '-map', '0:a:0?', '-vf', "scale='if(gt(iw,ih),-2,min(1080,iw))':'if(gt(iw,ih),min(1080,ih),-2)',format=yuv420p",
        '-c:v', 'libx264', '-preset', 'slow', '-crf', '24', '-profile:v', 'high', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-map_metadata', '-1', tmp + '.mp4']);
      execFileSync('ffmpeg', ['-y', '-v', 'error', '-ss', '0.5', '-i', tmp + '.mp4', '-frames:v', '1', poster]);
      const sound = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', tmp + '.mp4']).toString().trim() !== '';
      const dur = +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tmp + '.mp4']).toString().trim() || 0;
      vid = {mp4: tmp + '.mp4', poster: await fs.readFile(poster), sound, dur: Math.round(dur * 10) / 10};
      await fs.rm(poster, {force: true});
    } catch (e) { console.warn(`! ${rel}: this video could not be converted, left in inbox/ (${e.message.split('\n')[0]})`); continue; }
  }
  let x = null;
  if (!vid) try { x = await exifr.parse(buf, {reviveValues: false, pick: ['DateTimeOriginal', 'CreateDate', 'FocalLength', 'FNumber', 'ExposureTime', 'ISO', 'ImageDescription']}); } catch {}
  let taken = side.taken;
  const raw = x && (x.DateTimeOriginal || x.CreateDate);
  if (!taken && typeof raw === 'string') { const m = raw.match(/^(\d{4}):(\d\d):(\d\d)[ T](\d\d):(\d\d)/); if (m) taken = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`; }
  if (!taken) { taken = new Date().toISOString().slice(0, 16); console.warn(`! ${rel}: no capture date found, using today`); }
  const date = taken.slice(0, 10), time = taken.slice(11, 16);

  const folder = rel.split(path.sep).length > 1 ? rel.split(path.sep)[0] : null;
  const fixed = side.stop && stopIds.has(side.stop) ? side.stop : folder && stopIds.has(folder) ? folder : null;

  const id = `${date.replace(/-/g, '')}-${(time || '0000').replace(':', '')}-${hash}`;
  if (vid) await fs.rename(vid.mp4, path.join(IMG, `${id}.mp4`)).catch(async () => { await fs.copyFile(vid.mp4, path.join(IMG, `${id}.mp4`)); await fs.rm(vid.mp4); });
  const img = sharp(vid ? vid.poster : buf, {failOn: 'none'}).rotate();
  const upright = await img.clone().toBuffer({resolveWithObject: true});
  let {width: W, height: H} = upright.info;
  const scale = Math.min(1, 2048 / Math.max(W, H));
  const fw = Math.round(W * scale), fh = Math.round(H * scale);
  const src = sharp(upright.data);
  const sizes = WIDTHS.filter(w => w < fw); sizes.push(fw);
  for (const w of sizes) await src.clone().resize({width: w}).avif({quality: 52, effort: 4}).toFile(path.join(IMG, `${id}-${w}.avif`));
  await src.clone().resize({width: fw}).jpeg({quality: 82, mozjpeg: true}).toFile(path.join(IMG, `${id}.jpg`));
  const lqip = 'data:image/webp;base64,' + (await src.clone().resize({width: 20}).blur(0.6).webp({quality: 45}).toBuffer()).toString('base64');

  diary.photos.push({
    id, hash, date, time, stop: fixed || stopFor(date), ...(fixed ? {stopFixed: true} : {}),
    w: fw, h: fh, sizes,
    caption: (side.caption ?? (typeof x?.ImageDescription === 'string' ? x.ImageDescription : '')).trim(),
    size: ['big', 'header'].includes(side.size) ? side.size : side.hero ? 'big' : 'normal',
    exif: side.exif || exifLine(x),
    ...(vid ? {video: true, sound: vid.sound, dur: vid.dur} : {}),
    ...(side.batch ? {batch: String(side.batch), seq: +side.seq || 0} : {}),
    lqip
  });
  known.add(hash); added++;
  console.log(`+ ${rel} → ${id} (${diary.photos.at(-1).stop})`);
  await done();
}

// Re-place photos by date (the route may have changed), unless a stop was chosen on purpose.
for (const p of diary.photos) if (!p.stopFixed || !stopIds.has(p.stop)) { p.stop = stopFor(p.date); delete p.stopFixed; }
diary.photos.sort((a, b) => (a.date + a.time + a.id).localeCompare(b.date + b.time + b.id));

// Photos removed from the tray on the post page: trash/<hash> marks a photo for deletion.
const TRASH = path.join(ROOT, 'trash');
const trash = (await fs.readdir(TRASH).catch(() => [])).filter(f => /^[0-9a-f]{8}$/.test(f));
if (trash.length) {
  const gone = new Set(trash);
  const before = diary.photos.length;
  diary.photos = diary.photos.filter(p => !gone.has(p.hash));
  for (const f of trash) await fs.rm(path.join(TRASH, f), {force: true});
  console.log(`- removed ${before - diary.photos.length} photo(s) from the tray`);
}

// Layouts: layouts/<stop-id>.json is one location's page, built on the post page.
// {"blocks": [{"id", "t": "full|single|tall|row|photo-text|mosaic|quote|text", "p": [hash or null...], "side": "left|right", "h", "b"}],
//  "desktop": [block ids] (optional, wide screens), "phone": [block ids] (optional, phones; with both set the two views are separate layouts), "captions": {hash: text}}
// Only photos placed in a block are shown on the site; the rest wait in the tray.
diary.notes = [];
diary.layouts = {};
const LAYOUTS = path.join(ROOT, 'layouts');
for (const f of (await fs.readdir(LAYOUTS).catch(() => [])).sort()) {
  const m = f.match(/^([a-z0-9-]+)\.json$/);
  if (!m || !stopIds.has(m[1])) continue;
  try {
    const L = JSON.parse(await fs.readFile(path.join(LAYOUTS, f), 'utf8'));
    const blocks = (L.blocks || []).filter(b => b && typeof b.t === 'string');
    if (blocks.length) diary.layouts[m[1]] = {blocks, ...(Array.isArray(L.desktop) ? {desktop: L.desktop} : {}), ...(Array.isArray(L.phone) ? {phone: L.phone} : {}), captions: L.captions || {}};
  } catch (e) { console.warn(`! layouts/${f}: ${e.message}`); }
}

// Remove image files that no photo points to any more.
const keep = new Set(diary.photos.map(p => p.id));
let removed = 0;
for (const f of await fs.readdir(IMG)) {
  if (f.startsWith('.')) continue;
  const id = f.replace(/-\d+\.avif$/, '').replace(/\.(jpg|mp4)$/, '');   /* careful: a hash can be all digits */
  if (!keep.has(id)) { await fs.rm(path.join(IMG, f)); removed++; }
}

await fs.writeFile(DIARY, JSON.stringify(diary, null, 1) + '\n');
console.log(`Done: ${added} new photo(s), ${diary.photos.length} in total, ${Object.keys(diary.layouts).length} layout(s)${removed ? `, ${removed} old file(s) removed` : ''}.`);

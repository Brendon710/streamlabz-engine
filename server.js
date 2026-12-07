const http = require('http');
const { spawn } = require('child_process');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const SECRET = process.env.ENGINE_SECRET || 'slz-engine-default';
const YTDLP = process.env.YTDLP || './yt-dlp';
const FFMPEG = process.env.FFMPEG || './ffmpeg';
const TTL = 12 * 60 * 1000;

const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type,range,authorization',
  'access-control-allow-methods': 'GET,POST,OPTIONS',
  'access-control-expose-headers': 'content-range,content-length,accept-ranges',
};
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('base64url').slice(0, 20);
const enc = (u) => { const b = Buffer.from(u).toString('base64url'); return b + '.' + sign(b); };
const dec = (t) => {
  const parts = String(t || '').split('.');
  if (parts.length !== 2 || sign(parts[0]) !== parts[1]) return null;
  try { return Buffer.from(parts[0], 'base64url').toString(); } catch (e) { return null; }
};
const json = (res, obj, status = 200) => {
  res.writeHead(status, { ...cors, 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};
const videoId = (raw) => {
  const t = String(raw || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(t)) return t;
  try {
    const u = new URL(t);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1, 12);
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/\/(shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[2];
  } catch (e) {}
  return null;
};

function run(bin, args, ms) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} }, ms || 45000);
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString().slice(0, 4000); });
    p.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: String(e.message) }); });
  });
}

const cache = new Map();

async function resolve(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.ts < TTL) return { data: hit.data, cached: true };
  const url = 'https://www.youtube.com/watch?v=' + id;
  const args = ['-J', '--no-warnings', '--no-playlist', '--extractor-args', 'youtube:player_client=tv,android_vr,ios', url];
  let r = await run(YTDLP, args, 45000);
  let info = null;
  try { info = JSON.parse(r.out); } catch (e) { info = null; }
  if (!info || !info.formats) {
    const r2 = await run(YTDLP, ['-J', '--no-warnings', '--no-playlist', url], 45000);
    try { info = JSON.parse(r2.out); } catch (e) { info = null; }
    if (!info) return { error: (r.err || r2.err || 'extract failed').split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 300) };
  }
  const fmts = info.formats || [];
  const audioOnly = fmts.filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && f.url);
  audioOnly.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0));
  const videos = fmts.filter((f) => f.vcodec && f.vcodec !== 'none' && f.url && (f.ext === 'mp4' || f.ext === 'webm'));
  const seen = new Set();
  const vlist = [];
  for (const v of videos.sort((a, b) => (b.height || 0) - (a.height || 0))) {
    const h = v.height || 0;
    if (!h || seen.has(h)) continue;
    seen.add(h);
    vlist.push({ height: h, quality: String(h), label: h + 'p', ext: v.ext, size: v.filesize || v.filesize_approx || 0, url: v.url });
  }
  const data = {
    id,
    title: info.title || '',
    channel: info.channel || info.uploader || '',
    duration: info.duration || 0,
    thumbnail: info.thumbnail || 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg',
    live: !!info.is_live,
    audio: audioOnly.length ? { url: audioOnly[0].url, mime: audioOnly[0].ext === 'webm' ? 'audio/webm' : 'audio/mp4', abr: Math.round(audioOnly[0].abr || audioOnly[0].tbr || 128) } : null,
    videos: vlist,
  };
  cache.set(id, { ts: Date.now(), data });
  return { data, cached: false };
}

function base(req) {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return proto + '://' + host;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

  if (p === '/health') return json(res, { ok: true, engine: 'streamlabz', ytdlp: YTDLP, ffmpeg: FFMPEG, cached: cache.size });

  if (p === '/resolve') {
    const id = videoId(u.searchParams.get('id') || u.searchParams.get('url'));
    if (!id) return json(res, { ok: false, error: 'bad id' }, 400);
    const r = await resolve(id);
    if (!r.data) return json(res, { ok: false, error: r.error || 'failed' }, 502);
    const b = base(req);
    const d = r.data;
    const prox = (kind, q, br) => b + '/file?t=' + enc(d.id) + '&k=' + kind + (q ? '&q=' + q : '') + (br ? '&br=' + br : '');
    return json(res, {
      ok: true,
      cached: r.cached,
      data: {
        id: d.id, title: d.title, channel: d.channel, duration: d.duration, thumbnail: d.thumbnail, live: d.live,
        audio: d.audio ? { mime: d.audio.mime, bitrate: d.audio.abr, url: prox('audio', '', 128), mp3_128: prox('audio', '', 128), mp3_192: prox('audio', '', 192), mp3_320: prox('audio', '', 320) } : null,
        videos: d.videos.map((v) => ({ height: v.height, quality: v.quality, label: v.label, ext: v.ext, size: v.size, url: prox('video', v.quality, '') })),
      },
    });
  }

  if (p === '/file') {
    const id = dec(u.searchParams.get('t'));
    if (!id) return json(res, { ok: false, error: 'bad token' }, 403);
    const kind = u.searchParams.get('k') === 'audio' ? 'audio' : 'video';
    const r = await resolve(id);
    if (!r.data) return json(res, { ok: false, error: r.error || 'failed' }, 502);
    const d = r.data;

    if (kind === 'audio') {
      if (!d.audio) return json(res, { ok: false, error: 'no audio' }, 502);
      const br = Math.min(Math.max(Number(u.searchParams.get('br')) || 128, 64), 320);
      res.writeHead(200, { ...cors, 'content-type': 'audio/mpeg', 'content-disposition': 'attachment; filename="' + (d.title || id).replace(/[^\w\- ]/g, '').slice(0, 60) + '.mp3"' });
      const ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', d.audio.url, '-vn', '-f', 'mp3', '-b:a', br + 'k', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
      ff.stdout.pipe(res);
      ff.on('error', () => { try { res.end(); } catch (e) {} });
      req.on('close', () => { try { ff.kill('SIGKILL'); } catch (e) {} });
      return;
    }

    const want = Number(u.searchParams.get('q')) || 0;
    let pick = d.videos.find((v) => v.height === want) || d.videos[0];
    if (!pick) return json(res, { ok: false, error: 'no video' }, 502);
    const range = req.headers.range || 'bytes=0-';
    let up;
    try {
      up = await fetch(pick.url, { headers: { range, 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000) });
    } catch (e) { return json(res, { ok: false, error: 'timeout' }, 504); }
    if (!up.ok && up.status !== 206) return json(res, { ok: false, error: 'upstream ' + up.status }, 502);
    const h = { ...cors, 'content-type': pick.ext === 'webm' ? 'video/webm' : 'video/mp4', 'accept-ranges': 'bytes' };
    const cr = up.headers.get('content-range'); if (cr) h['content-range'] = cr;
    const cl = up.headers.get('content-length'); if (cl) h['content-length'] = cl;
    res.writeHead(up.status === 206 ? 206 : 200, h);
    const reader = up.body.getReader();
    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) await new Promise((r2) => res.once('drain', r2));
      }
      res.end();
    };
    pump().catch(() => { try { res.end(); } catch (e) {} });
    return;
  }

  return json(res, { ok: true, service: 'streamlabz-engine', endpoints: ['/health', '/resolve?id=', '/file?t=&k=audio|video'] });
});

server.listen(PORT, () => console.log('streamlabz engine on ' + PORT));

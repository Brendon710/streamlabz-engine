const http = require("http");
const https = require("https");
const { spawn, execFile } = require("child_process");
const { URL } = require("url");

process.on("uncaughtException", function (e) { console.error("uncaught:", e && e.message); });
process.on("unhandledRejection", function (e) { console.error("unhandled:", e && e.message); });

const PORT = process.env.PORT || 10000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const CLIENT_ARGS = ["--extractor-args", "youtube:player_client=default,tv,android_vr,web_safari", "--no-warnings", "--no-playlist"];
const cache = new Map();
const TTL = 5 * 60 * 1000;

function cors(res) {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "*");
  res.setHeader("access-control-allow-methods", "GET,OPTIONS");
  res.setHeader("access-control-expose-headers", "content-range,content-length,accept-ranges");
}
function json(res, obj, code) {
  cors(res);
  res.writeHead(code || 200, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function parseId(input) {
  if (!input) return null;
  const s = String(input).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s.indexOf("http") === 0 ? s : "https://" + s);
    if (u.hostname.indexOf("youtu.be") >= 0) return u.pathname.slice(1, 12);
    const v = u.searchParams.get("v");
    if (v) return v.slice(0, 11);
    const m = u.pathname.match(/\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  } catch (e) {}
  const m2 = s.match(/([A-Za-z0-9_-]{11})/);
  return m2 ? m2[1] : null;
}
function ytdlpJson(id) {
  return new Promise(function (resolve, reject) {
    const args = ["-J"].concat(CLIENT_ARGS, ["https://www.youtube.com/watch?v=" + id]);
    execFile("yt-dlp", args, { maxBuffer: 67108864, timeout: 90000 }, function (err, stdout, stderr) {
      if (err) return reject(new Error(String(stderr || err.message || "").slice(0, 400)));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error("bad json")); }
    });
  });
}
function pickFormats(info) {
  const fmts = (info.formats || []).filter(function (f) { return f.url; });
  const video = fmts.filter(function (f) { return f.vcodec && f.vcodec !== "none" && f.height; })
    .map(function (f) {
      return { id: f.format_id, ext: f.ext, height: f.height, sizeBytes: f.filesize || f.filesize_approx || 0,
               url: f.url, mime: f.ext === "webm" ? "video/webm" : "video/mp4" };
    }).sort(function (a, b) { return b.height - a.height; });
  const audio = fmts.filter(function (f) { return f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"); })
    .map(function (f) {
      return { id: f.format_id, ext: f.ext, abr: f.abr || 0, sizeBytes: f.filesize || f.filesize_approx || 0,
               url: f.url, mime: f.ext === "webm" ? "audio/webm" : "audio/mp4" };
    }).sort(function (a, b) { return b.abr - a.abr; });
  return { video: video, audio: audio };
}
async function resolveInfo(id) {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.t < TTL) return { info: hit.data, cache: "hit" };
  const raw = await ytdlpJson(id);
  const pf = pickFormats(raw);
  const info = {
    id: raw.id || id, title: raw.title || "", channel: raw.uploader || raw.channel || "",
    duration: Math.round(raw.duration || 0), thumbnail: raw.thumbnail || "",
    live: !!(raw.is_live || raw.live_status === "is_live"),
    hls: raw.manifest_url || null,
    video: pf.video, audio: pf.audio,
  };
  cache.set(id, { t: Date.now(), data: info });
  return { info: info, cache: "miss" };
}
function pickVideo(info, q) {
  const want = parseInt(q) || 360;
  const v = info.video;
  return v.find(function (x) { return x.height === want; }) ||
         v.find(function (x) { return x.height <= want; }) || v[v.length - 1] || null;
}
function proxyMedia(res, req, target, mime) {
  const headers = { "user-agent": UA, referer: "https://www.youtube.com/" };
  if (req.headers.range) headers.range = req.headers.range;
  const up = https.get(target, { headers: headers }, function (ur) {
    cors(res);
    const h = { "content-type": mime || ur.headers["content-type"] || "application/octet-stream", "accept-ranges": "bytes" };
    if (ur.headers["content-length"]) h["content-length"] = ur.headers["content-length"];
    if (ur.headers["content-range"]) h["content-range"] = ur.headers["content-range"];
    res.writeHead(ur.statusCode || 200, h);
    ur.pipe(res);
  });
  up.on("error", function () { json(res, { ok: false, error: "upstream fetch failed" }, 502); });
  req.on("close", function () { up.destroy(); });
}
function streamMp3(res, req, id, bitrate) {
  const br = [128, 192, 320].indexOf(parseInt(bitrate)) >= 0 ? parseInt(bitrate) : 192;
  const ytdlp = spawn("yt-dlp", ["-f", "bestaudio/best"].concat(CLIENT_ARGS, ["-o", "-", "https://www.youtube.com/watch?v=" + id]));
  const ff = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-f", "mp3", "-b:a", br + "k", "pipe:1"]);
  cors(res);
  res.writeHead(200, { "content-type": "audio/mpeg", "accept-ranges": "none", "x-bitrate": String(br) });
  ytdlp.stdout.pipe(ff.stdin);
  ff.stdout.pipe(res);
  function kill() {
    try { ytdlp.kill("SIGKILL"); } catch (e) {}
    try { ff.kill("SIGKILL"); } catch (e) {}
  }
  req.on("close", kill);
  ytdlp.on("error", function () { try { res.end(); } catch (e) {} });
  ff.on("error", function () { try { res.end(); } catch (e) {} });
}

const server = http.createServer(async function (req, res) {
  const u = new URL(req.url, "http://localhost:" + PORT);
  const p = u.pathname.replace(/\/+$/, "");
  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
  try {
    if (p === "" || p === "/" || p === "/health") {
      return json(res, { ok: true, engine: "streamlabz-engine", ffmpeg: true, cached: cache.size, uptime: Math.round(process.uptime()) });
    }
    if (p === "/version") {
      return execFile("yt-dlp", ["--version"], { timeout: 20000 }, function (e, out) {
        json(res, { ok: !e, ytdlp: String(out || "").trim(), err: e ? String(e.message) : null });
      });
    }
    if (p === "/resolve") {
      const id = parseId(u.searchParams.get("id") || u.searchParams.get("url"));
      if (!id) return json(res, { ok: false, error: "bad id" }, 400);
      try {
        const r = await resolveInfo(id);
        return json(res, Object.assign({ ok: true, cache: r.cache }, r.info));
      } catch (e) { return json(res, { ok: false, error: String(e.message).slice(0, 400) }, 502); }
    }
    if (p === "/file") {
      const id = parseId(u.searchParams.get("t") || u.searchParams.get("id"));
      const kind = String(u.searchParams.get("k") || u.searchParams.get("type") || "video").toLowerCase();
      if (!id) return json(res, { ok: false, error: "bad id" }, 400);
      if (kind === "audio" && u.searchParams.get("raw") !== "1") {
        return streamMp3(res, req, id, u.searchParams.get("br"));
      }
      let info;
      try { info = (await resolveInfo(id)).info; }
      catch (e) { return json(res, { ok: false, error: String(e.message).slice(0, 300) }, 502); }
      if (kind === "audio") {
        const a = info.audio[0];
        if (!a) return json(res, { ok: false, error: "no audio stream" }, 404);
        return proxyMedia(res, req, a.url, a.mime);
      }
      if (info.live && info.hls) return json(res, { ok: true, live: true, hls: info.hls });
      const v = pickVideo(info, u.searchParams.get("q"));
      if (!v) return json(res, { ok: false, error: "no video stream" }, 404);
      return proxyMedia(res, req, v.url, v.mime);
    }
    return json(res, { ok: false, error: "not found", endpoints: ["/health", "/resolve?id=", "/file?t=&k=audio|video&q=&br="] }, 404);
  } catch (e) {
    return json(res, { ok: false, error: String(e.message).slice(0, 300) }, 500);
  }
});
server.listen(PORT, "0.0.0.0", function () { console.log("streamlabz-engine listening on " + PORT + " node " + process.version); });

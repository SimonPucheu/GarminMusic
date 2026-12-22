/**
 * Receives GET /gmusic/upload?url=<youtube music url> (with an X-API-Key header) and
 * downloads it as mp3 with yt-dlp. No npm dependencies.
 *
 * Config via environment variables, or a .env file next to this script
 * (Node >= 20.12):
 *   YTM_SECRET      REQUIRED. Shared secret, must match the extension's SECRET.
 *   YTM_OUTPUT_DIR  where mp3 files are stored (default: ~/music-downloads,
 *                   i.e. outside the git repo)
 *   YTM_HOST        bind address (default: 127.0.0.1, put nginx/caddy in front)
 *   YTM_PORT        port (default: 8080 - pick a free one if you run other servers)
 *   YTM_YTDLP       yt-dlp executable (default: yt-dlp)
 *   YTM_COOKIES     optional path to a cookies.txt (Netscape format) exported from a
 *                   logged-in YouTube session; needed when YouTube shows
 *                   "Sign in to confirm you're not a bot". Keep it OUTSIDE the repo
 *                   and writable (yt-dlp refreshes it).
 *   YTM_JS_RUNTIME  optional JS runtime for yt-dlp, e.g. "node" or "node:/usr/bin/node"
 *                   (only needed if Deno is not installed)
 */
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

// Load .env from the script's folder if there is one (never committed to git).
try {
  process.loadEnvFile(path.join(__dirname, ".env"));
} catch {
  /* no .env file: rely on real environment variables */
}

const expandHome = (p) =>
  p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;

const OUTPUT_DIR = path.resolve(
  expandHome(process.env.YTM_OUTPUT_DIR || "~/music-downloads")
);
const HOST = process.env.YTM_HOST || "127.0.0.1";
const PORT = parseInt(process.env.YTM_PORT || "8080", 10);
const YTDLP = process.env.YTM_YTDLP || "yt-dlp";
const SECRET = process.env.YTM_SECRET || "";
const COOKIES = process.env.YTM_COOKIES ? expandHome(process.env.YTM_COOKIES) : "";
const JS_RUNTIME = process.env.YTM_JS_RUNTIME || "";

if (!SECRET) {
  console.error("YTM_SECRET is not set (put it in .env or the environment). Exiting.");
  process.exit(1);
}

// Constant-time comparison, so the key can't be guessed by timing.
const sha = (v) => crypto.createHash("sha256").update(v).digest();
const keyOk = (given) => crypto.timingSafeEqual(sha(given), sha(SECRET));

const ALLOWED_HOSTS = new Set([
  "music.youtube.com",
  "www.youtube.com",
  "youtube.com",
  "youtu.be",
]);
const MAX_QUEUE = 100;

const queue = [];
let running = false;

function validUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && ALLOWED_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function download(url) {
  return new Promise((resolve) => {
    // Same options as the old Windows .bat file.
    // An argument array (no shell) means the URL can never be run as a command.
    const args = [
      "-x",
      "--audio-format", "mp3",
      "--audio-quality", "0",
      "--embed-metadata",
      "--embed-thumbnail",
      "--no-playlist",
      ...(COOKIES ? ["--cookies", COOKIES] : []),
      ...(JS_RUNTIME ? ["--js-runtimes", JS_RUNTIME] : []),
      "-P", OUTPUT_DIR,
      "-o", "%(title)s.%(ext)s",
      url,
    ];
    console.log(`[download] start: ${url}`);
    const child = spawn(YTDLP, args, { stdio: "inherit" });
    child.on("error", (err) => {
      console.error(`[download] could not start ${YTDLP}: ${err.message}`);
      resolve();
    });
    child.on("close", (code) => {
      console.log(`[download] done (exit ${code}): ${url}`);
      resolve();
    });
  });
}

// One download at a time, in the order received.
async function processQueue() {
  if (running) return;
  running = true;
  while (queue.length) {
    await download(queue.shift());
  }
  running = false;
}

function reply(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

function getLibraryTracks() {
  return fs
    .readdirSync(OUTPUT_DIR, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && path.extname(entry.name).toLowerCase() === ".mp3"
    )
    .map((entry) => {
      const filePath = path.join(OUTPUT_DIR, entry.name);
      const stat = fs.statSync(filePath);
      const id = sha(`${entry.name}\0${stat.size}\0${stat.mtimeMs}`).toString("hex");
      return {
        id,
        name: path.basename(entry.name, path.extname(entry.name)),
        filename: entry.name,
        size: stat.size,
        modifiedAt: stat.mtime.toISOString(),
        downloadUrl: `/gmusic/tracks/${id}`,
      };
    })
    .sort((a, b) => a.filename.localeCompare(b.filename));
}

function findLibraryTrack(id) {
  return getLibraryTracks().find((track) => track.id === id);
}

const server = http.createServer((req, res) => {
  console.log(`[http] ${req.method} ${req.url}`);
  const parsed = new URL(req.url, "http://localhost");
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  const trackMatch = pathname.match(/^\/gmusic\/tracks\/([a-f0-9]{64})$/);
  const isLibraryRequest = pathname === "/gmusic/tracks" || trackMatch;

  if (req.method === "GET" && pathname === "/gmusic") {
    res.writeHead(307, {
      Location: `/gmusic/upload${parsed.search}`,
      "Cache-Control": "no-store",
    });
    return res.end();
  }

  if (
    req.method !== "GET" ||
    (pathname !== "/gmusic/upload" && !isLibraryRequest)
  ) {
    return reply(res, 404, { error: "not found" });
  }

  if (!keyOk(String(req.headers["x-api-key"] || ""))) {
    return reply(res, 401, { error: "unauthorized" });
  }

  if (pathname === "/gmusic/tracks") {
    try {
      res.setHeader("Cache-Control", "no-store");
      return reply(res, 200, { tracks: getLibraryTracks() });
    } catch (err) {
      console.error(`[library] could not list music: ${err.message}`);
      return reply(res, 500, { error: "could not list music" });
    }
  }

  if (trackMatch) {
    let track;
    try {
      track = findLibraryTrack(trackMatch[1]);
    } catch (err) {
      console.error(`[library] could not find track: ${err.message}`);
      return reply(res, 500, { error: "could not find track" });
    }
    if (!track) {
      return reply(res, 404, { error: "track not found" });
    }

    const filePath = path.join(OUTPUT_DIR, track.filename);
    const stream = fs.createReadStream(filePath);
    stream.on("error", (err) => {
      console.error(`[library] could not read ${track.filename}: ${err.message}`);
      if (!res.headersSent) {
        reply(res, err.code === "ENOENT" ? 404 : 500, {
          error: err.code === "ENOENT" ? "track not found" : "could not read track",
        });
      } else {
        res.destroy();
      }
    });
    stream.on("open", () => {
      const safeFilename = track.filename
        .replace(/[^\x20-\x7E]/g, "_")
        .replace(/["\\]/g, "_");
      const encodedFilename = encodeURIComponent(track.filename).replace(
        /[!'()*]/g,
        (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
      );
      res.writeHead(200, {
        "Content-Type": "audio/mpeg",
        "Content-Length": track.size,
        "Content-Disposition":
          `attachment; filename="${safeFilename}"; filename*=UTF-8''${encodedFilename}`,
        ETag: `"${track.id}"`,
      });
      stream.pipe(res);
    });
    return;
  }

  const url = parsed.searchParams.get("url") || "";
  if (!validUrl(url)) {
    return reply(res, 400, { error: "missing or invalid YouTube url" });
  }
  if (queue.length >= MAX_QUEUE) {
    return reply(res, 503, { error: "queue full, try again later" });
  }

  queue.push(url);
  processQueue();
  reply(res, 202, { status: "queued", url });
});

fs.mkdirSync(OUTPUT_DIR, { recursive: true });
server.listen(PORT, HOST, () => {
  console.log(`Listening on ${HOST}:${PORT}, saving to ${OUTPUT_DIR}`);
  console.log(`yt-dlp: ${YTDLP} | js runtime: ${JS_RUNTIME || "(default: deno)"}`);
  if (!COOKIES) {
    console.log("cookies: NOT configured (YTM_COOKIES unset)");
  } else if (!fs.existsSync(COOKIES)) {
    console.log(`cookies: file NOT FOUND at ${COOKIES}`);
  } else {
    try {
      fs.accessSync(COOKIES, fs.constants.R_OK | fs.constants.W_OK);
      console.log(`cookies: ${COOKIES} (readable and writable)`);
    } catch {
      console.log(`cookies: ${COOKIES} exists but is NOT readable/writable by this user`);
    }
  }
});

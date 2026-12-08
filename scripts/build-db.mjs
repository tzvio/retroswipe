#!/usr/bin/env node
// Builds data/games.json for RetroSwipe.
//
//   1. Lists every screenshot in the libretro-thumbnails repo for each console (GitHub API).
//   2. Downloads the LaunchBox Games Database (one public zip, no key needed) and reads the
//      games, community ratings and details for each console.
//   3. Matches game titles to screenshot file names, keeps games that pass the quality bar,
//      merges in the hand-curated list from games.js, and writes data/games.json.
//
// Usage:
//   node scripts/build-db.mjs [options]
//
// Options:
//   --consoles snes,md     only these consoles (default: all in games.js)
//   --min-score 7.8        minimum *weighted* score out of 10 (default 7.8). See weighted() below.
//   --prior 10             how many "average" votes each game is padded with (default 10).
//                          Higher = harsher on games with few ratings.
//   --min-votes 3          ignore games with fewer ratings than this (default 3)
//   --floor 12             keep at least this many games per console, best first, as long as
//                          they're above the overall average (default 12), so small libraries
//                          like the Atari 2600 aren't wiped out by the bar
//   --homebrew             also include modern homebrew (new games made for old consoles)
//   --refresh              download everything again (LaunchBox updates its file daily)
//   --offline              use only cached data (no network)
//   --report               write data/unmatched.txt with rated games that had no screenshot
//
// Optional: GITHUB_TOKEN raises GitHub's API limit (60 requests/hour without it; a full
// build needs about 2 per console, so it's rarely needed).

import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createReadStream, createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = process.env.RETRO_CACHE_DIR || path.join(ROOT, ".cache");
const OUT = process.env.RETRO_OUT || path.join(ROOT, "data", "games.json");

// ---------- options ----------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const MIN_SCORE = Number(opt("min-score", 7.8));
const PRIOR = Number(opt("prior", 10));
const MIN_VOTES = Number(opt("min-votes", 3));
const FLOOR = Number(opt("floor", 12));
const HOMEBREW = flag("homebrew");
const REFRESH = flag("refresh");
const OFFLINE = flag("offline");

// ---------- load consoles + curated games from games.js ----------
async function loadCatalogue() {
  const code = await fs.readFile(path.join(ROOT, "games.js"), "utf8");
  const ctx = { window: {} };
  vm.runInNewContext(code, ctx);
  return ctx.window;
}

// ---------- small helpers ----------
async function cached(file, fetcher) {
  const p = path.join(CACHE, file);
  if (!REFRESH) {
    try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { /* not cached */ }
  }
  if (OFFLINE) throw new Error(`--offline: no cache for ${file}`);
  const data = await fetcher();
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, JSON.stringify(data));
  return data;
}

// Title normalisation used on both sides of the match.
//   "Legend of Zelda, The - A Link to the Past (USA)"  -> "legend of zelda a link to the past"
//   "The Legend of Zelda: A Link to the Past"           -> "legend of zelda a link to the past"
function norm(title) {
  return title
    .replace(/\.png$/i, "")
    .replace(/\s*[([][^)\]]*[)\]]/g, "")             // (USA) (Rev 1) [hack] …
    .replace(/^(.*?), (The|A|An)(\s+-\s+|:\s*|$)/i, "$2 $1$3") // "Zelda, The - X" -> "The Zelda - X"
    .normalize("NFD").replace(/[̀-ͯ]/g, "")  // Pokémon -> Pokemon
    .toLowerCase()
    .replace(/[&_]/g, " and ")
    .replace(/['’.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^(the|a|an) /, "")
    .replace(/ and /g, " ")
    .replace(/ /g, "");          // "Ghouls 'n Ghosts" / "Ghouls'n Ghosts", "Duck Tales" / "DuckTales"
}

// Lower is better: prefer USA releases, first discs, and avoid betas/hacks/re-releases.
const UNRELEASED = 100;
function releaseScore(file) {
  const tags = (file.match(/\(([^)]*)\)/g) || []).join(" ");
  let s = 0;
  if (/USA/.test(tags)) s += 0;
  else if (/World/.test(tags)) s += 1;
  else if (/Europe/.test(tags)) s += 2;
  else if (/Japan/.test(tags)) s += 3;
  else s += 4;
  if (/Rev \d|v1\.\d/.test(tags)) s += 0.5;
  if (/Disc [2-9]/.test(tags)) s += 20;
  // Not a real retail release: the game is dropped if this is the only screenshot (see UNRELEASED).
  if (/Beta|Proto|Demo|Sample|Kiosk|Pre-Release|Pirate|Hack|Debug/i.test(tags)) s += UNRELEASED;
  if (/\[/.test(file) || /\(\d{4}-\d{2}(-\d{2})?\)/.test(file)) s += UNRELEASED; // ROM-set junk, dated builds
  // Legit but not the original cartridge: used only when nothing better exists.
  if (/Unl|Aftermarket|Homebrew|Virtual Console|Switch Online|Collection|Classic Mini|Competition|Program|Sega Channel|Satellaview|Nintendo Power|Arcade/i.test(tags)) s += 10;
  s += 0.1 * Math.max(0, (file.match(/\(/g) || []).length - 1); // plain "(USA)" beats "(USA) (Extra)"
  return s;
}

// ---------- 1. screenshot index from libretro-thumbnails ----------
async function github(url) {
  const headers = { "User-Agent": "retroswipe-build", Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`GitHub ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function snapIndex(repo) {
  const files = await cached(`thumbs/${repo}.json`, async () => {
    const root = await github(`https://api.github.com/repos/libretro-thumbnails/${repo}/git/trees/master`);
    const snaps = root.tree.find((t) => t.path === "Named_Snaps");
    if (!snaps) throw new Error(`${repo} has no Named_Snaps folder`);
    const list = await github(`https://api.github.com/repos/libretro-thumbnails/${repo}/git/trees/${snaps.sha}`);
    if (list.truncated) console.warn(`  ! ${repo} listing was truncated by GitHub`);
    return list.tree.filter((t) => t.type === "blob" && t.path.endsWith(".png")).map((t) => t.path.slice(0, -4));
  });

  // normalised title -> best file name
  const best = new Map();
  for (const f of files) {
    const key = norm(f);
    if (!key) continue;
    const cur = best.get(key);
    if (!cur || releaseScore(f) < releaseScore(cur)) best.set(key, f);
  }
  return { count: files.length, best };
}

// ---------- 2. LaunchBox Games Database ----------
// One public zip (~110 MB, refreshed daily) holding every game LaunchBox knows, as XML.
// No account or API key needed. https://gamesdb.launchbox-app.com
const LB_URL = "https://gamesdb.launchbox-app.com/Metadata.zip";
const LB_ZIP = path.join(CACHE, "launchbox", "Metadata.zip");
const LB_SKIP = new Set(["ROM Hack", "Unreleased", "DLC", "Early Access"]);

async function launchboxZip() {
  let have = false;
  try { await fs.access(LB_ZIP); have = true; } catch {}
  if (have && !REFRESH) return LB_ZIP;
  if (OFFLINE) throw new Error(`--offline: ${path.relative(ROOT, LB_ZIP)} hasn't been downloaded yet`);
  console.log("Downloading the LaunchBox Games Database (~110 MB)…");
  const res = await fetch(LB_URL);
  if (!res.ok) throw new Error(`LaunchBox download failed: HTTP ${res.status}`);
  await fs.mkdir(path.dirname(LB_ZIP), { recursive: true });
  const tmp = LB_ZIP + ".part";
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  await fs.rename(tmp, LB_ZIP);
  return LB_ZIP;
}

// Minimal zip reader: find one entry via the central directory and stream it through inflate.
async function zipEntryStream(zipPath, entryName) {
  const fh = await fs.open(zipPath);
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (eocd < 0) throw new Error("Metadata.zip looks corrupt (no end of central directory); re-run with --refresh");
    const cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    for (let i = 0; i + 46 <= cd.length && cd.readUInt32LE(i) === 0x02014b50;) {
      const method = cd.readUInt16LE(i + 10), compSize = cd.readUInt32LE(i + 20);
      const nameLen = cd.readUInt16LE(i + 28), extraLen = cd.readUInt16LE(i + 30), commentLen = cd.readUInt16LE(i + 32);
      const localOffset = cd.readUInt32LE(i + 42);
      const name = cd.toString("utf8", i + 46, i + 46 + nameLen);
      if (name === entryName) {
        const lh = Buffer.alloc(30);
        await fh.read(lh, 0, 30, localOffset);
        const dataStart = localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
        const raw = createReadStream(zipPath, { start: dataStart, end: dataStart + compSize - 1 });
        if (method === 0) return raw;
        if (method === 8) return raw.pipe(zlib.createInflateRaw());
        throw new Error(`Unsupported zip compression method ${method}`);
      }
      i += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error(`${entryName} not found in Metadata.zip`);
  } finally {
    await fh.close();
  }
}

const XML_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unxml = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : XML_ENTITIES[e] ?? m);
const fields = (block) => {
  const o = {};
  for (const [, k, v] of block.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) o[k] = unxml(v);
  return o;
};

// Stream Metadata.xml (~530 MB) and keep only games for our platforms, in a shape the rest
// of the script uses: rating on a 0-100 scale, plus vote count and alternate names.
async function launchboxGames(platforms) {
  const zip = await launchboxZip();
  const { mtimeMs } = await fs.stat(zip);
  const cacheFile = path.join(CACHE, "launchbox", "games.json");
  const want = [...platforms].sort().join("|");
  try {
    const c = JSON.parse(await fs.readFile(cacheFile, "utf8"));
    if (c.v === 2 && c.zipMtime === mtimeMs && c.platforms === want) return c.games;
  } catch { /* parse below */ }

  process.stdout.write("Reading LaunchBox data…");
  const byPlatform = Object.fromEntries([...platforms].map((p) => [p, []]));
  const alts = new Map(); // DatabaseID -> [alternate names]
  const stream = await zipEntryStream(zip, "Metadata.xml");
  stream.setEncoding("utf8");
  const ELEMENT = /<(Game|GameAlternateName)>([\s\S]*?)<\/\1>/g;
  let buf = "";
  for await (const chunk of stream) {
    buf += chunk;
    ELEMENT.lastIndex = 0;
    let m, consumed = 0;
    while ((m = ELEMENT.exec(buf))) {
      consumed = ELEMENT.lastIndex;
      const f = fields(m[2]);
      if (m[1] === "GameAlternateName") {
        if (f.AlternateName) (alts.get(f.DatabaseID) || alts.set(f.DatabaseID, []).get(f.DatabaseID)).push(f.AlternateName);
      } else if (byPlatform[f.Platform] && f.CommunityRating && !LB_SKIP.has(f.ReleaseType)) {
        byPlatform[f.Platform].push(f);
      }
    }
    // keep only a possibly-incomplete element at the end of the buffer
    const rest = buf.slice(consumed);
    const open = rest.lastIndexOf("<Game");
    buf = open >= 0 ? rest.slice(open) : rest.slice(-16);
  }

  const games = {};
  for (const [platform, list] of Object.entries(byPlatform)) {
    games[platform] = list.map((f) => ({
      id: f.DatabaseID,
      name: f.Name,
      alts: alts.get(f.DatabaseID) || [],
      rating: (parseFloat(f.CommunityRating) / 5) * 100,
      votes: parseInt(f.CommunityRatingCount || "0", 10),
      year: parseInt(f.ReleaseYear || (f.ReleaseDate || "").slice(0, 4), 10) || null,
      genres: (f.Genres || "").split(";").map((s) => s.trim()).filter(Boolean),
      players: parseInt(f.MaxPlayers || "0", 10) || null,
      dev: f.Developer || "",
      summary: f.Overview || "",
      video: f.VideoURL || "",
      wiki: f.WikipediaURL || "",
      type: f.ReleaseType || "",
    }));
  }
  process.stdout.write(` ${Object.values(games).reduce((t, l) => t + l.length, 0)} rated games on these consoles\n\n`);
  await fs.mkdir(path.dirname(cacheFile), { recursive: true });
  await fs.writeFile(cacheFile, JSON.stringify({ v: 2, zipMtime: mtimeMs, platforms: want, games }));
  return games;
}

// ---------- 3. shaping ----------
// LaunchBox genres -> the site's genre filter (first match wins; games often list several).
function pickGenre(g) {
  const has = (x) => g.genres.includes(x);
  if (has("Role-Playing")) return "RPG";
  if (has("Horror")) return "Survival Horror";
  if (has("Fighting")) return "Fighting";
  if (has("Beat 'em Up")) return "Beat 'em up";
  if (has("Racing")) return "Racing";
  if (has("Sports")) return "Sports";
  if (has("Platform")) return "Platformer";
  if (has("Shooter")) return "Shooter";
  if (has("Strategy")) return "Strategy";
  if (has("Stealth") || (has("Action") && has("Adventure"))) return "Action-Adventure";
  if (has("Adventure") || has("Visual Novel")) return "Adventure";
  if (has("Puzzle")) return "Puzzle";
  if (["Life Simulation", "Flight Simulator", "Vehicle Simulation", "Construction and Management Simulation", "Sandbox"].some(has)) return "Simulation";
  if (has("Action")) return "Action";
  if (["Board Game", "Casino", "Music", "Party", "Pinball", "Quiz", "Compilation", "Education"].some(has)) return "Party & Misc";
  return "Other";
}

const pickPlayers = (g) => (g.players > 1 ? `1-${g.players}` : g.players === 1 ? "1" : undefined);
const pickDev = (g) => g.dev.split(/\s*;\s*/).filter(Boolean).slice(0, 2).join(" / ") || undefined;

// Cut long descriptions at a sentence boundary so the card stays readable.
function shorten(text, max = 340) {
  if (!text) return "";
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 120 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "") + "…";
}

// Try every name LaunchBox knows for the game and keep the best-ranked file.
// Exact names win; only if none match, fall back to looser variants
// ("Disney's DuckTales" -> "DuckTales", "Phantasy Star IV: The End of the Millennium" -> "Phantasy Star IV").
function findSnap(g, best) {
  const names = [g.name, ...g.alts];
  const loose = names.flatMap((n) => [
    n.replace(/^(Disney's|Disney|Tom Clancy's|Sid Meier's|Capcom's|Namco's|Konami's)\s+/i, ""),
    n.split(/:\s| - /)[0],
  ]).filter((n) => norm(n).length >= 4 && !names.includes(n));

  for (const tier of [names, loose]) {
    const hits = tier.map((n) => best.get(norm(n))).filter(Boolean);
    if (hits.length) return hits.sort((a, b) => releaseScore(a) - releaseScore(b))[0];
  }
  return null;
}

// ---------- main ----------
async function main() {
  const { CONSOLES, GAMES: CURATED } = await loadCatalogue();
  const only = opt("consoles", null)?.split(",");
  const keys = Object.keys(CONSOLES).filter((k) => !only || only.includes(k));

  const out = [];
  const raw = {}; // console -> { games, best } for looking up curated games below the bar
  const unmatched = [];

  // Load everything first: the weighted score needs the average across all consoles.
  const lb = await launchboxGames(new Set(keys.map((k) => CONSOLES[k].launchbox).filter(Boolean)));
  for (const key of keys) {
    const con = CONSOLES[key];
    if (!con.launchbox) { console.warn(`  ! ${key} has no launchbox platform in games.js, skipping`); continue; }
    const { count, best } = await snapIndex(con.repo);
    // Modern homebrew (new games for old consoles) is left out unless --homebrew is passed.
    const games = (lb[con.launchbox] || []).filter((g) => HOMEBREW || g.type !== "Homebrew");
    raw[key] = { games, best, count };
  }

  // Bayesian average (like IMDb's Top 250): pad every game with PRIOR votes at the overall
  // average, so a 4.9 from 6 votes doesn't outrank a 4.7 from 900. Few votes -> pulled to average.
  const all = Object.values(raw).flatMap((r) => r.games);
  const AVG = all.reduce((t, g) => t + g.rating, 0) / all.length;
  const weighted = (g) => (g.votes * g.rating + PRIOR * AVG) / (g.votes + PRIOR);
  const BAR = MIN_SCORE * 10; // --min-score is out of 10, like the site; ratings here are 0-100
  console.log(`Quality bar: weighted score ≥ ${MIN_SCORE}/10 (prior ${PRIOR} votes at the average of ${(AVG / 10).toFixed(2)}/10), ≥ ${MIN_VOTES} votes, at least ${FLOOR} per console\n`);

  for (const key of Object.keys(raw)) {
    const con = CONSOLES[key];
    const { games, best, count } = raw[key];
    const ranked = games
      .filter((g) => g.votes >= MIN_VOTES && weighted(g) > AVG)
      .sort((a, b) => weighted(b) - weighted(a));

    let kept = 0;
    const seen = new Set();
    for (const g of ranked) {
      if (weighted(g) < BAR && kept >= FLOOR) break;
      const snap = findSnap(g, best);
      if (!snap) { unmatched.push(`${key}\t${g.votes}\t${g.name}`); continue; }
      if (releaseScore(snap) >= UNRELEASED) { unmatched.push(`${key}\t${g.votes}\t${g.name}\t(only a prototype/hack: ${snap})`); continue; }
      // An unlicensed game (bootleg, unofficial sequel…) must match an unlicensed cartridge,
      // not borrow the official game's screenshot through a shared name.
      if (g.type === "Unlicensed" && !/\bUnl\b/.test(snap)) { unmatched.push(`${key}\t${g.votes}\t${g.name}\t(unlicensed, but only matched ${snap})`); continue; }
      if (seen.has(snap)) continue; // two entries resolving to the same cartridge
      seen.add(snap);

      out.push({
        title: g.name,
        console: key,
        year: g.year,
        genre: pickGenre(g),
        rating: Math.round(g.rating) / 10, // shown as LaunchBox has it; the weighting only decides inclusion
        votes: g.votes,
        dev: pickDev(g),
        players: pickPlayers(g),
        desc: shorten(g.summary),
        snap,
        video: g.video || undefined,
        wiki: g.wiki || undefined,
        lb: `https://gamesdb.launchbox-app.com/games/details/${g.id}`,
        _key: norm(g.name),
      });
      kept++;
    }
    console.log(`  ${con.name.padEnd(22)} ${String(kept).padStart(4)} kept  (${games.length} rated on LaunchBox, ${count} screenshots)`);
  }

  // Merge the hand-curated list: curated text/genre wins, LaunchBox rating wins when we have one.
  let added = 0;
  for (const c of CURATED) {
    if (!keys.includes(c.console)) continue;
    const match = out.find((g) => g.console === c.console && (g.snap === c.snap || g._key === norm(c.title)));
    if (match) {
      Object.assign(match, {
        title: c.title, genre: c.genre, desc: c.desc, players: c.players ?? match.players,
        dev: c.dev ?? match.dev, year: c.year ?? match.year, snap: c.snap,
      });
    } else {
      // Not in the kept set (usually below the quality bar). Still include it, but with
      // LaunchBox's rating rather than the hand-written estimate, so all scores share one source.
      const { games = [], best } = raw[c.console] || {};
      const ig = games
        .filter((g) => findSnap(g, best) === c.snap || norm(g.name) === norm(c.title))
        .sort((a, b) => b.votes - a.votes)[0];
      out.push({
        ...c,
        ...(ig ? {
          rating: Math.round(ig.rating) / 10, votes: ig.votes, video: ig.video || undefined, wiki: ig.wiki || undefined,
          lb: `https://gamesdb.launchbox-app.com/games/details/${ig.id}`,
        } : {}),
        curated: true,
      });
      added++;
    }
  }

  const games = out
    .filter((g) => g.year)
    .map(({ _key, ...g }) => Object.fromEntries(Object.entries(g).filter(([, v]) => v !== undefined && v !== "")))
    .sort((a, b) => a.console.localeCompare(b.console) || a.title.localeCompare(b.title));

  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.writeFile(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), source: "LaunchBox Games Database + libretro-thumbnails", games }));

  if (flag("report")) {
    await fs.writeFile(path.join(path.dirname(OUT), "unmatched.txt"),
      "console\tvotes\ttitle (rated on LaunchBox, passed the quality bar, but no screenshot match)\n" + unmatched.join("\n") + "\n");
  }

  const kb = (Buffer.byteLength(JSON.stringify(games)) / 1024).toFixed(0);
  console.log(`\nWrote ${games.length} games to data/games.json (${kb} KB; ${added} curated-only entries)`);
  if (unmatched.length) console.log(`${unmatched.length} rated games had no screenshot match${flag("report") ? " → data/unmatched.txt" : " (use --report to list them)"}`);
}

main().catch((e) => { console.error(`\nError: ${e.message}`); process.exit(1); });

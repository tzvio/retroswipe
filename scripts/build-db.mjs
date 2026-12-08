#!/usr/bin/env node
// Builds data/games.json for RetroSwipe.
//
//   1. Lists every screenshot in the libretro-thumbnails repo for each console (GitHub API).
//   2. Fetches rated games per console from IGDB (needs Twitch API credentials).
//   3. Matches IGDB titles to screenshot file names, keeps games that pass the quality bar,
//      merges in the hand-curated list from games.js, and writes data/games.json.
//
// Usage:
//   TWITCH_CLIENT_ID=... TWITCH_CLIENT_SECRET=... node scripts/build-db.mjs [options]
//
// Options:
//   --consoles snes,md     only these consoles (default: all in games.js)
//   --min-score 74         minimum *weighted* score, 0-100 (default 74). See weighted() below.
//   --prior 10             how many "average" votes each game is padded with (default 10).
//                          Higher = harsher on games with few ratings.
//   --min-votes 3          ignore games with fewer IGDB ratings than this (default 3)
//   --floor 12             keep at least this many games per console, best first, as long as
//                          they're above the overall average (default 12), so small libraries
//                          like the Atari 2600 aren't wiped out by the bar
//   --refresh              ignore the local cache and download everything again
//   --offline              use only cached data (no network)
//   --report               write data/unmatched.txt with rated games that had no screenshot
//
// Optional: GITHUB_TOKEN raises GitHub's API limit (60 requests/hour without it; a full
// build needs about 2 per console, so it's rarely needed).

import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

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
const MIN_SCORE = Number(opt("min-score", 74));
const PRIOR = Number(opt("prior", 10));
const MIN_VOTES = Number(opt("min-votes", 3));
const FLOOR = Number(opt("floor", 12));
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// ---------- 2. IGDB ----------
let token = null;
async function igdbToken() {
  if (token) return token;
  const { TWITCH_CLIENT_ID: id, TWITCH_CLIENT_SECRET: secret } = process.env;
  if (!id || !secret) {
    throw new Error(
      "Missing TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET.\n" +
      "Register an app at https://dev.twitch.tv/console/apps (OAuth redirect: http://localhost) to get them."
    );
  }
  const res = await fetch(
    `https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(id)}&client_secret=${encodeURIComponent(secret)}&grant_type=client_credentials`,
    { method: "POST" }
  );
  if (!res.ok) throw new Error(`Twitch auth failed (${res.status}): ${await res.text()}`);
  token = (await res.json()).access_token;
  return token;
}

async function igdb(endpoint, body, attempt = 0) {
  const res = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
    method: "POST",
    headers: {
      "Client-ID": process.env.TWITCH_CLIENT_ID,
      Authorization: `Bearer ${await igdbToken()}`,
      Accept: "application/json",
    },
    body,
  });
  if (res.status === 429 && attempt < 5) { await sleep(1000 * (attempt + 1)); return igdb(endpoint, body, attempt + 1); }
  if (!res.ok) throw new Error(`IGDB ${endpoint} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  await sleep(260); // IGDB allows 4 requests/second
  return res.json();
}

const IGDB_FIELDS = [
  "name", "slug", "url", "summary",
  "total_rating", "total_rating_count", "aggregated_rating", "aggregated_rating_count",
  "first_release_date", "release_dates.y", "release_dates.platform",
  "genres.name", "themes.name", "game_modes.name",
  "multiplayer_modes.platform", "multiplayer_modes.offlinemax", "multiplayer_modes.offlinecoopmax",
  "involved_companies.developer", "involved_companies.company.name",
  "alternative_names.name",
].join(",");

async function igdbGamesFor(key, platformId) {
  // Cache the raw IGDB response so re-runs (e.g. tweaking thresholds) are instant.
  // The fetch floor is deliberately loose (1 vote) so --min-votes can be raised later offline.
  return cached(`igdb/${key}.json`, async () => {
    const all = [];
    for (let offset = 0; ; offset += 500) {
      const page = await igdb(
        "games",
        `fields ${IGDB_FIELDS}; where platforms = (${platformId}) & total_rating_count >= 1 & version_parent = null; sort total_rating_count desc; limit 500; offset ${offset};`
      );
      all.push(...page);
      process.stdout.write(`\r  IGDB ${key}: ${all.length} rated games`);
      if (page.length < 500) break;
    }
    process.stdout.write("\n");
    return all;
  });
}

// ---------- 3. shaping ----------
const GENRE_ORDER = [
  ["Role-playing (RPG)", "RPG"],
  ["Fighting", "Fighting"],
  ["Hack and slash/Beat 'em up", "Beat 'em up"],
  ["Racing", "Racing"],
  ["Sport", "Sports"],
  ["Platform", "Platformer"],
  ["Shooter", "Shooter"],
  ["Strategy", "Strategy"], ["Turn-based strategy (TBS)", "Strategy"],
  ["Real Time Strategy (RTS)", "Strategy"], ["Tactical", "Strategy"],
  ["Simulator", "Simulation"],
  ["Adventure", "Adventure"], ["Point-and-click", "Adventure"], ["Visual Novel", "Adventure"],
  ["Puzzle", "Puzzle"],
  ["Arcade", "Arcade"],
  ["Pinball", "Party & Misc"], ["Card & Board Game", "Party & Misc"],
  ["Quiz/Trivia", "Party & Misc"], ["Music", "Party & Misc"],
];

function pickGenre(g) {
  const names = new Set((g.genres || []).map((x) => x.name));
  for (const [igdbName, ours] of GENRE_ORDER) if (names.has(igdbName)) return ours;
  return "Other";
}

function pickYear(g, platformId) {
  const ys = (g.release_dates || []).filter((d) => d.platform === platformId && d.y).map((d) => d.y);
  if (ys.length) return Math.min(...ys);
  return g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null;
}

function pickPlayers(g, platformId) {
  const mm = (g.multiplayer_modes || []).filter((m) => m.platform === platformId);
  const max = Math.max(0, ...mm.map((m) => Math.max(m.offlinemax || 0, m.offlinecoopmax || 0)));
  if (max > 1) return `1-${max}`;
  const modes = (g.game_modes || []).map((m) => m.name);
  if (modes.length && modes.every((m) => m === "Single player")) return "1";
  return undefined;
}

function pickDev(g) {
  const devs = (g.involved_companies || []).filter((c) => c.developer && c.company).map((c) => c.company.name);
  return devs.slice(0, 2).join(" / ") || undefined;
}

// Cut long IGDB summaries at a sentence boundary so the card stays readable.
function shorten(text, max = 340) {
  if (!text) return "";
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 120 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "") + "…";
}

// Try every name IGDB knows for the game and keep the best-ranked file.
// Exact names win; only if none match, fall back to looser variants
// ("Disney's DuckTales" -> "DuckTales", "Phantasy Star IV: The End of the Millennium" -> "Phantasy Star IV").
function findSnap(g, best) {
  const names = [g.name, ...(g.alternative_names || []).map((a) => a.name)];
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
  const stats = [];

  // Download everything first: the weighted score needs the average across all consoles.
  for (const key of keys) {
    const con = CONSOLES[key];
    if (!con.igdb) { console.warn(`  ! ${key} has no igdb id in games.js, skipping`); continue; }
    const { count, best } = await snapIndex(con.repo);
    const games = (await igdbGamesFor(key, con.igdb)).filter((g) => g.total_rating != null);
    raw[key] = { games, best, count };
  }

  // Bayesian average (like IMDb's Top 250): pad every game with PRIOR votes at the overall
  // average, so a 92 from 6 votes doesn't outrank an 88 from 900. Few votes -> pulled to average.
  const all = Object.values(raw).flatMap((r) => r.games);
  const AVG = all.reduce((t, g) => t + g.total_rating, 0) / all.length;
  const weighted = (g) => {
    const v = g.total_rating_count ?? 0;
    return (v * g.total_rating + PRIOR * AVG) / (v + PRIOR);
  };
  console.log(`Quality bar: weighted score ≥ ${MIN_SCORE} (prior ${PRIOR} votes at the average of ${AVG.toFixed(1)}), ≥ ${MIN_VOTES} votes, at least ${FLOOR} per console\n`);

  for (const key of Object.keys(raw)) {
    const con = CONSOLES[key];
    const { games, best, count } = raw[key];
    const ranked = games
      .filter((g) => (g.total_rating_count ?? 0) >= MIN_VOTES && weighted(g) > AVG)
      .sort((a, b) => weighted(b) - weighted(a));

    let kept = 0;
    const seen = new Set();
    for (const g of ranked) {
      if (weighted(g) < MIN_SCORE && kept >= FLOOR) break;
      const snap = findSnap(g, best);
      if (!snap) { unmatched.push(`${key}\t${g.total_rating_count}\t${g.name}`); continue; }
      if (releaseScore(snap) >= UNRELEASED) { unmatched.push(`${key}\t${g.total_rating_count}\t${g.name}\t(only a prototype/hack: ${snap})`); continue; }
      if (seen.has(snap)) continue; // two IGDB entries resolving to the same cartridge
      seen.add(snap);

      out.push({
        title: g.name,
        console: key,
        year: pickYear(g, con.igdb),
        genre: pickGenre(g),
        rating: Math.round(g.total_rating) / 10, // shown as IGDB has it; the weighting only decides inclusion
        votes: g.total_rating_count,
        dev: pickDev(g),
        players: pickPlayers(g, con.igdb),
        desc: shorten(g.summary),
        snap,
        igdb: g.url,
        _key: norm(g.name),
      });
      kept++;
    }
    stats.push({ console: con.name, screenshots: count, rated: games.length, kept });
    console.log(`  ${con.name.padEnd(22)} ${String(kept).padStart(4)} kept  (${games.length} rated on IGDB, ${count} screenshots)`);
  }

  // Merge the hand-curated list: curated text/genre wins, IGDB rating wins when we have one.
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
      // IGDB's rating rather than the hand-written estimate, so all scores share one source.
      const { games = [], best } = raw[c.console] || {};
      const ig = games
        .filter((g) => findSnap(g, best) === c.snap || norm(g.name) === norm(c.title))
        .sort((a, b) => (b.total_rating_count ?? 0) - (a.total_rating_count ?? 0))[0];
      out.push({
        ...c,
        ...(ig ? { rating: Math.round(ig.total_rating) / 10, votes: ig.total_rating_count, igdb: ig.url } : {}),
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
  await fs.writeFile(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), source: "IGDB.com + libretro-thumbnails", games }));

  if (flag("report")) {
    await fs.writeFile(path.join(path.dirname(OUT), "unmatched.txt"),
      "console\tvotes\ttitle (rated on IGDB, passed the quality bar, but no screenshot match)\n" + unmatched.join("\n") + "\n");
  }

  const kb = (Buffer.byteLength(JSON.stringify(games)) / 1024).toFixed(0);
  console.log(`\nWrote ${games.length} games to data/games.json (${kb} KB; ${added} curated-only entries)`);
  if (unmatched.length) console.log(`${unmatched.length} rated games had no screenshot match${flag("report") ? " → data/unmatched.txt" : " (use --report to list them)"}`);
}

main().catch((e) => { console.error(`\nError: ${e.message}`); process.exit(1); });

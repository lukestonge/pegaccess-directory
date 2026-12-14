#!/usr/bin/env node
/**
 * expand-directory.mjs — Nationwide US PEG station discovery, enrichment, and live verification.
 *
 * Uses PEGAccess Studio's discovery engine + Open-Meteo geocoding + Zippopotam + live HTTP
 * verification to enrich existing stations and add verified 4/5–5/5 stations across US states.
 *
 * Usage:
 *   node scripts/expand-directory.mjs --seeds=scripts/us-station-seeds.json [--min-score=4] [--enrich-existing] [--dry-run] [--concurrency=5]
 */
import { makeAppSafe, directoryProblems } from './app-contract.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onRequestPost as discoverPost } from '../../PEGAccess/Studio-Web/functions/api/discover.js';
import { countVideos } from './check-feeds.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.resolve(__dirname, '..');
const STATIONS_PATH = path.join(DIR, 'stations.json');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const STATE_NAMES = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California',
  CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia',
  HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland',
  MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri',
  MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey',
  NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio',
  OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina',
  SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont',
  VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  DC: 'District of Columbia',
};

const DEFAULT_BOARD_KEYWORDS = {
  'City Council': ['city council', 'town council', 'selectboard', 'select board', 'selectmen', 'board of supervisors', 'commissioners'],
  Planning: ['planning', 'plan commission'],
  Zoning: ['zoning', 'zba', 'appeals', 'adjustment'],
  Finance: ['finance', 'budget', 'appropriations'],
  School: ['school', 'education', 'boe'],
};

const DEFAULT_BOARD_ORDER = ['City Council', 'Planning', 'Zoning', 'Finance', 'School', 'Community'];

const BRAND_PALETTES = [
  { primaryHex: '#2F6B47', secondaryHex: '#1E462E', ambientTopHex: '#1D422C', ambientMidHex: '#101815', ambientBottomHex: '#0D1311' },
  { primaryHex: '#2B5B84', secondaryHex: '#1A3954', ambientTopHex: '#1A3A57', ambientMidHex: '#0F1722', ambientBottomHex: '#0C1119' },
  { primaryHex: '#8C3B32', secondaryHex: '#5C251F', ambientTopHex: '#57241E', ambientMidHex: '#1A1213', ambientBottomHex: '#120E0F' },
  { primaryHex: '#4F5D75', secondaryHex: '#2D3748', ambientTopHex: '#2C3648', ambientMidHex: '#12161E', ambientBottomHex: '#0D1016' },
  { primaryHex: '#2E6F73', secondaryHex: '#1D494C', ambientTopHex: '#1B4649', ambientMidHex: '#101A1B', ambientBottomHex: '#0C1214' },
];

function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function makeStationId(municipality, state, stationName) {
  const m = slugify(municipality);
  const st = slugify(state);
  const name = slugify(stationName).slice(0, 26).replace(/-+$/, '');
  return `${m}-${st}-${name || 'peg'}`.slice(0, 44).replace(/-+$/, '');
}

function paletteFor(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return BRAND_PALETTES[h % BRAND_PALETTES.length];
}

async function fetchQuick(url, headers = {}, timeoutMs = 10000) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, ...headers },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res;
  } catch {
    return null;
  }
}

async function verifyHLS(url, headers = {}) {
  if (!url) return false;
  const res = await fetchQuick(url, headers, 12000);
  if (!res || !res.ok) return false;
  const text = await res.text().catch(() => '');
  return text.includes('#EXTM3U');
}

async function verifyVOD(vp) {
  if (!vp || !vp.type || vp.type === 'none') return false;
  if (vp.recentFeedURL) {
    const res = await fetchQuick(vp.recentFeedURL, vp.requestHeaders || {}, 12000);
    if (!res || !res.ok) return false;
    const text = await res.text().catch(() => '');
    const n = countVideos(vp.type, text);
    return n === null ? text.length > 80 : n > 0;
  }
  if (vp.type === 'cablecast' && vp.apiBaseURL) {
    const base = vp.apiBaseURL.replace(/\/+$/, '');
    const recentFeedURL = `${base}/shows?include=vod&page_size=30`;
    const res = await fetchQuick(recentFeedURL, vp.requestHeaders || {}, 12000);
    if (res && res.ok) {
      const text = await res.text().catch(() => '');
      const n = countVideos('cablecast', text);
      if (n && n > 0) {
        vp.recentFeedURL = recentFeedURL;
        return true;
      }
    }
  }
  if (vp.type === 'youtube') {
    if (!vp.channelID && vp.archiveWebURL) {
      const m = vp.archiveWebURL.match(/\/channel\/(UC[A-Za-z0-9_-]+)/);
      if (m) vp.channelID = m[1];
    }
    if (vp.channelID) {
      const recentFeedURL = `https://www.youtube.com/feeds/videos.xml?channel_id=${vp.channelID}`;
      const res = await fetchQuick(recentFeedURL, {}, 10000);
      if (res && res.ok) {
        const text = await res.text().catch(() => '');
        if (countVideos('youtube', text) > 0) {
          vp.recentFeedURL = recentFeedURL;
          return true;
        }
      }
    }
  }
  if (vp.type === 'champds' && vp.tenantSlug) {
    const res = await fetchQuick(`https://play.champds.com/${vp.tenantSlug}/archive/1`, {}, 10000);
    return Boolean(res && res.ok);
  }
  if (vp.type === 'townHallStreams' && vp.tenantSlug) {
    const res = await fetchQuick(`https://townhallstreams.com/towns/${vp.tenantSlug}`, {}, 10000);
    return Boolean(res && res.ok);
  }
  if (vp.type === 'civicClerk' && vp.tenantSlug) {
    const res = await fetchQuick(`https://${vp.tenantSlug}.portal.civicclerk.com/`, {}, 10000);
    return Boolean(res && res.ok);
  }
  return false;
}

async function verifyCalendar(cal) {
  if (!cal?.url) return false;
  if (cal.type === 'ical') {
    const res = await fetchQuick(cal.url, {}, 10000);
    if (!res || !res.ok) return false;
    const text = await res.text().catch(() => '');
    return text.includes('BEGIN:VCALENDAR');
  }
  const res = await fetchQuick(cal.url, {}, 10000);
  return Boolean(res && res.ok);
}

async function verifyBulletin(bul) {
  if (!bul?.url) return false;
  const res = await fetchQuick(bul.url, {}, 10000);
  if (!res || !res.ok) return false;
  const text = await res.text().catch(() => '');
  if (bul.type === 'rss') return /<rss|<feed|<item>|<entry>/i.test(text);
  return text.length > 200;
}

async function verifyLogo(url) {
  if (!url) return false;
  const res = await fetchQuick(url, {}, 8000);
  if (!res || !res.ok) return false;
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  return ct.startsWith('image/') && !ct.includes('svg+xml');
}

async function findFallbackLogo(urls) {
  for (const pageUrl of urls.filter(Boolean)) {
    const res = await fetchQuick(pageUrl, {}, 7000);
    if (!res || !res.ok) continue;
    const html = (await res.text().catch(() => '')).slice(0, 120000);
    const candidates = [];
    for (const re of [
      /<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]+href=["']([^"']+)["']/i,
      /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
      /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+\.(?:png|webp|jpg|jpeg)(?:\?[^"']*)?)["']/i,
    ]) {
      const m = html.match(re);
      if (m?.[1]) {
        try {
          candidates.push(new URL(m[1], res.url).href);
        } catch {}
      }
    }
    for (const c of candidates) {
      if (await verifyLogo(c)) return c;
    }
  }
  return '';
}

async function geocodeUS(municipality, state) {
  const fullState = STATE_NAMES[state.toUpperCase()] || state;
  let weather = null;
  let zipCode = '';

  try {
    const u = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(municipality)}&count=15&language=en&format=json&countryCode=US`;
    const res = await fetchQuick(u, {}, 8000);
    if (res && res.ok) {
      const data = await res.json();
      const match = (data.results || []).find(
        (r) =>
          (r.admin1 || '').toLowerCase() === fullState.toLowerCase() ||
          (r.admin1 || '').toLowerCase().includes(fullState.toLowerCase())
      ) || (data.results || [])[0];
      if (match) {
        weather = {
          displayName: `${municipality}, ${state.toUpperCase()}`,
          latitude: Number(match.latitude.toFixed(4)),
          longitude: Number(match.longitude.toFixed(4)),
          timeZone: match.timezone || 'America/New_York',
        };
      }
    }
  } catch {}

  try {
    const zRes = await fetchQuick(
      `https://api.zippopotam.us/us/${encodeURIComponent(state.toLowerCase())}/${encodeURIComponent(municipality.toLowerCase())}`,
      {},
      6000
    );
    if (zRes && zRes.ok) {
      const zData = await zRes.json();
      const place = (zData.places || [])[0];
      if (place?.['post code']) zipCode = place['post code'];
    }
  } catch {}

  return { weather, zipCode };
}

async function runDiscover(seed) {
  const req = new Request('http://localhost/api/discover', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      municipality: seed.municipality,
      state: seed.state,
      stationURL: seed.stationURL || '',
      municipalURL: seed.municipalURL || '',
    }),
  });
  const res = await discoverPost({ request: req, env: {} });
  if (!res.ok) return null;
  return res.json();
}

async function probeCablecastDirect(stationURL) {
  if (!stationURL) return null;
  let origin;
  try {
    origin = new URL(stationURL).origin;
  } catch {
    return null;
  }
  const apiBase = `${origin}/CablecastAPI/v1`;
  const [lsRes, showsRes] = await Promise.all([
    fetchQuick(`${apiBase}/livestreams`, {}, 9000),
    fetchQuick(`${apiBase}/shows?include=vod&page_size=30`, {}, 9000),
  ]);

  const liveChannels = [];
  if (lsRes && lsRes.ok) {
    try {
      const data = await lsRes.json();
      for (const ls of data.liveStreams || []) {
        const url = ls.streamUrl || '';
        if (url && /\.m3u8/i.test(url)) {
          const streamOrigin = new URL(url).origin;
          liveChannels.push({
            id: `cablecast-${ls.id}`,
            name: ls.name || `Channel ${ls.channel || ls.id}`,
            shortLabel: (ls.name || `CH ${ls.channel || ls.id}`).slice(0, 18),
            subtitle: 'Live Broadcast',
            hlsURL: url,
            requestHeaders: {
              Referer: `${streamOrigin}/`,
              Origin: streamOrigin,
            },
          });
        }
      }
    } catch {}
  }

  let vodProvider = null;
  if (showsRes && showsRes.ok) {
    try {
      const text = await showsRes.text();
      if (countVideos('cablecast', text) > 0) {
        vodProvider = {
          type: 'cablecast',
          apiBaseURL: apiBase,
          recentFeedURL: `${apiBase}/shows?include=vod&page_size=30`,
          archiveWebURL: `${origin}/internetchannel/`,
        };
      }
    } catch {}
  }

  if (liveChannels.length === 0 && !vodProvider) return null;
  return { liveChannels, vodProvider };
}

async function probeAndBuild(seed) {
  const [disc, ccDirect] = await Promise.all([
    runDiscover(seed),
    probeCablecastDirect(seed.stationURL),
  ]);
  if (!disc && !ccDirect) return null;

  const rawLive = [
    ...(ccDirect?.liveChannels || []),
    ...(disc?.liveChannels || []),
  ];
  const seenHls = new Set();
  const dedupedLive = rawLive.filter((ch) => {
    if (!ch?.hlsURL || seenHls.has(ch.hlsURL)) return false;
    seenHls.add(ch.hlsURL);
    return true;
  });

  // Verify live channels
  const verifiedLive = [];
  for (const ch of dedupedLive.slice(0, 6)) {
    if (await verifyHLS(ch.hlsURL, ch.requestHeaders || {})) {
      verifiedLive.push(ch);
    }
  }

  // Verify VOD provider (prefer direct Cablecast API if found, else discover.js result)
  let vodProvider = ccDirect?.vodProvider
    ? { ...ccDirect.vodProvider }
    : disc?.vodProvider && disc.vodProvider.type && disc.vodProvider.type !== 'none'
      ? { ...disc.vodProvider }
      : { type: 'none' };
  const vodOk = await verifyVOD(vodProvider);
  if (!vodOk) vodProvider = { type: 'none' };

  // Verify calendars
  const verifiedCals = [];
  for (const cal of (disc?.calendars || []).slice(0, 4)) {
    if (await verifyCalendar(cal)) verifiedCals.push(cal);
  }

  // Verify bulletins
  const verifiedBuls = [];
  for (const bul of (disc?.bulletins || []).slice(0, 3)) {
    if (await verifyBulletin(bul)) verifiedBuls.push(bul);
  }

  // Verify logo (with apple-touch-icon / og:image fallback)
  let logoURL = disc?.logoURL || '';
  if (logoURL && !(await verifyLogo(logoURL))) {
    logoURL = '';
  }
  if (!logoURL) {
    logoURL = await findFallbackLogo([seed.stationURL, disc?.discoveredStationURL, seed.municipalURL, disc?.discoveredMunicipalURL]);
  }

  // Geocode weather + ZIP
  const { weather, zipCode } = await geocodeUS(seed.municipality, seed.state);

  const pillars = {
    live: verifiedLive.length > 0,
    vod: vodProvider.type !== 'none',
    cal: verifiedCals.length > 0,
    bul: verifiedBuls.length > 0,
    logo: Boolean(logoURL),
  };
  const score = Object.values(pillars).filter(Boolean).length;
  const id = seed.id || makeStationId(seed.municipality, seed.state, seed.stationName);
  const pal = paletteFor(id);

  const station = {
    id,
    stationName: seed.stationName,
    shortBrandName: seed.shortBrandName || seed.stationName,
    municipality: seed.municipality,
    state: seed.state.toUpperCase(),
    ...(zipCode ? { zipCode } : {}),
    groupType: 'municipal',
    tagline: `${seed.municipality}, ${seed.state.toUpperCase()} Community Media`,
    websiteURL: seed.stationURL || disc?.discoveredStationURL || seed.municipalURL || '',
    municipalWebsiteURL: seed.municipalURL || disc?.discoveredMunicipalURL || '',
    ...(disc?.agendaCenterURL ? { agendaCenterURL: disc.agendaCenterURL } : {}),
    branding: {
      ...(logoURL ? { remoteLogoURL: logoURL, logoURL } : {}),
      symbolName: 'tv',
      ...pal,
    },
    liveChannels: verifiedLive,
    vodProvider,
    calendarSources: verifiedCals,
    ...(weather ? { weather } : {}),
    boardKeywords: DEFAULT_BOARD_KEYWORDS,
    boardOrder: DEFAULT_BOARD_ORDER,
    bulletinSources: verifiedBuls,
  };

  return { station, score, pillars };
}

async function runPool(items, limit, fn) {
  const results = [];
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      try {
        results[i] = await fn(items[i], i);
      } catch (err) {
        results[i] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function main() {
  const args = process.argv.slice(2);
  const seedsArg = (args.find((a) => a.startsWith('--seeds=')) || '').slice(8);
  const minScore = Number((args.find((a) => a.startsWith('--min-score=')) || '--min-score=4').slice(12));
  const concurrency = Number((args.find((a) => a.startsWith('--concurrency=')) || '--concurrency=5').slice(14));
  const maxPerState = Number((args.find((a) => a.startsWith('--max-per-state=')) || '--max-per-state=0').slice(16));
  const missingStatesOnly = args.includes('--missing-states');
  const enrichExisting = args.includes('--enrich-existing');
  const dryRun = args.includes('--dry-run');

  const doc = JSON.parse(fs.readFileSync(STATIONS_PATH, 'utf8'));
  const stations = doc.stations || [];
  let changed = 0;

  function saveDoc() {
    if (dryRun) return;
    doc.updatedAt = new Date().toISOString();
    // The iPhone app skips any town it can't decode: apply the safe fixes, then refuse to save a broken town.
    doc.stations = stations.map(makeAppSafe);
    const broken = directoryProblems(doc);
    if (broken.length) {
      throw new Error(`Not saving: ${broken.length} town(s) would be hidden in the app:\n` + broken.map((b) => `- ${b.id}: ${b.problems.join('; ')}`).join('\n'));
    }
    fs.writeFileSync(STATIONS_PATH, JSON.stringify(doc, null, 2) + '\n');
  }

  if (enrichExisting) {
    console.log(`\n=== Enriching incomplete existing stations (${stations.length} total) ===`);
    for (const s of stations) {
      const needsLive = !s.liveChannels || s.liveChannels.length === 0;
      const needsVod = !s.vodProvider || s.vodProvider.type === 'none' || !s.vodProvider.recentFeedURL;
      const needsCal = !s.calendarSources || s.calendarSources.length === 0;
      const needsBul = !s.bulletinSources || s.bulletinSources.length === 0;
      const needsLogo = !s.branding?.logoURL && !s.branding?.remoteLogoURL;
      const needsWx = !s.weather?.latitude;
      if (!needsLive && !needsVod && !needsCal && !needsBul && !needsLogo && !needsWx) continue;

      console.log(`Probing existing: ${s.id} (${s.municipality}, ${s.state})...`);
      const res = await probeAndBuild({
        id: s.id,
        municipality: s.municipality,
        state: s.state,
        stationName: s.stationName,
        stationURL: s.websiteURL,
        municipalURL: s.municipalWebsiteURL,
      });
      if (!res) continue;
      const found = res.station;
      let updated = [];

      if (needsLive && found.liveChannels.length > 0) {
        s.liveChannels = found.liveChannels;
        updated.push(`+${found.liveChannels.length} live`);
      }
      if (needsVod && found.vodProvider.type !== 'none' && found.vodProvider.recentFeedURL) {
        s.vodProvider = found.vodProvider;
        updated.push(`VOD:${found.vodProvider.type}`);
      } else if (s.vodProvider?.type === 'youtube' && s.vodProvider.channelID && !s.vodProvider.recentFeedURL) {
        const ytFeed = `https://www.youtube.com/feeds/videos.xml?channel_id=${s.vodProvider.channelID}`;
        const r = await fetchQuick(ytFeed, {}, 10000);
        if (r && r.ok && countVideos('youtube', await r.text()) > 0) {
          s.vodProvider.recentFeedURL = ytFeed;
          updated.push('VOD:youtube-rss');
        }
      }
      if (needsCal && found.calendarSources.length > 0) {
        s.calendarSources = found.calendarSources;
        updated.push(`+${found.calendarSources.length} cal`);
      }
      if (needsBul && found.bulletinSources.length > 0) {
        s.bulletinSources = found.bulletinSources;
        updated.push(`+${found.bulletinSources.length} bul`);
      }
      if (needsLogo && found.branding?.logoURL) {
        s.branding = { ...s.branding, logoURL: found.branding.logoURL, remoteLogoURL: found.branding.logoURL };
        updated.push('logo');
      }
      if (needsWx && found.weather) {
        s.weather = found.weather;
        updated.push('weather');
      }
      if (updated.length > 0) {
        changed++;
        saveDoc();
        console.log(`  ✓ Enriched ${s.id}: ${updated.join(', ')}`);
      } else {
        console.log(`  - No new verified feeds for ${s.id}`);
      }
    }
  }

  if (seedsArg) {
    const seeds = JSON.parse(fs.readFileSync(path.resolve(DIR, seedsArg), 'utf8'));
    const existingKeys = new Set(stations.map((s) => `${s.municipality.toLowerCase()}|${s.state.toUpperCase()}`));
    const existingStates = new Set(stations.map((s) => s.state.toUpperCase()));
    let pending = seeds.filter((s) => !existingKeys.has(`${s.municipality.toLowerCase()}|${s.state.toUpperCase()}`));
    if (missingStatesOnly) {
      pending = pending.filter((s) => !existingStates.has(s.state.toUpperCase()));
    }
    if (maxPerState > 0) {
      const perState = {};
      pending = pending.filter((s) => {
        const st = s.state.toUpperCase();
        perState[st] = (perState[st] || 0) + 1;
        return perState[st] <= maxPerState;
      });
    }
    console.log(`\n=== Discovering ${pending.length} new US station candidates (concurrency=${concurrency}, minScore=${minScore}) ===`);

    await runPool(pending, concurrency, async (seed) => {
      const res = await probeAndBuild(seed);
      if (!res) {
        console.log(`  ✗ ${seed.municipality}, ${seed.state} (${seed.stationName}) — discovery failed`);
        return null;
      }
      const p = res.pillars;
      const summary = `L:${p.live ? 1 : 0} V:${p.vod ? 1 : 0} C:${p.cal ? 1 : 0} B:${p.bul ? 1 : 0} G:${p.logo ? 1 : 0}`;
      const hasMedia = p.live || p.vod;
      const ok = res.score >= minScore && hasMedia && Boolean(res.station.weather);
      console.log(`  ${ok ? '✓' : '·'} [${res.score}/5] ${seed.municipality}, ${seed.state} — ${seed.stationName} (${summary})`);
      if (ok && !stations.some((x) => x.id === res.station.id)) {
        stations.push(res.station);
        changed++;
        saveDoc();
      }
      return ok ? res.station : null;
    });
  }

  if (changed > 0 && !dryRun) {
    saveDoc();
    console.log(`\nSaved ${stations.length} total stations (${changed} added/enriched) to stations.json`);
  } else {
    console.log(`\nDone (${changed} changes${dryRun ? ', dry-run' : ''}). Total stations: ${stations.length}`);
  }
}

process.on('uncaughtException', (err) => {
  if (err && err.code === 'ERR_ASSERTION' && String(err.stack || '').includes('undici')) {
    console.warn('  ! Ignored transient undici socket assertion');
    return;
  }
  console.error(err);
  process.exit(1);
});

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// What the iPhone app (StationModels.swift in lukestonge/PEGAccess; keep in step) needs from every town in stations.json. A town that breaks any of these
// is silently skipped by the app, so residents never see it. Used by expand-directory.mjs before it saves, and by
// the "App contract" workflow on every change to stations.json.
//
//   node scripts/app-contract.mjs            check stations.json, exit 1 on problems
//   node scripts/app-contract.mjs --fix      apply the safe fixes below, then check

const ENUMS = {
  groupType: ['municipal', 'schoolBoard', 'regionalPEG', 'county'],
  vod: ['castus', 'cablecast', 'telvue', 'viebit', 'civicClerk', 'townHallStreams', 'vimeo', 'youtube', 'genericJSON', 'sampleDemo', 'none', 'champds'],
  calendar: ['ical', 'civicClerk', 'townHallStreams', 'wakefieldHTML', 'sampleDemo'],
  bulletin: ['castusSlides', 'json', 'rss', 'webNewsHTML', 'googleSheetCSV', 'inline'],
};
const isURL = (v) => typeof v === 'string' && /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(v);

/** Safe, meaning-preserving fixes: drop empty strings (an optional URL must be absent, never ""), and give live
 *  channels the labels the app requires (name for shortLabel, "Live Broadcast" for subtitle). */
export function makeAppSafe(station) {
  const strip = (o) => {
    if (Array.isArray(o)) return o.map(strip);
    if (o && typeof o === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(o)) {
        if (v === '' || v === null) continue;
        out[k] = strip(v);
      }
      return out;
    }
    return o;
  };
  const s = strip(station);
  s.liveChannels = (s.liveChannels || []).map((ch) => ({
    ...ch,
    shortLabel: ch.shortLabel || String(ch.name || 'Live').slice(0, 18),
    subtitle: ch.subtitle || 'Live Broadcast',
  }));
  return s;
}

/** Everything about one town that would make the app skip it. Empty list = the app shows it. */
export function appProblems(s) {
  const p = [];
  const need = (cond, msg) => { if (!cond) p.push(msg); };
  need(typeof s.id === 'string' && s.id, 'id missing');
  for (const k of ['stationName', 'municipality', 'state', 'tagline']) need(typeof s[k] === 'string', `${k} missing`);
  need(ENUMS.groupType.includes(s.groupType), `groupType "${s.groupType}" unknown`);
  const b = s.branding || {};
  for (const k of ['primaryHex', 'secondaryHex', 'ambientTopHex', 'ambientMidHex', 'ambientBottomHex']) need(typeof b[k] === 'string', `branding.${k} missing`);
  need(typeof b.symbolName === 'string' && b.symbolName, 'branding.symbolName missing');
  need(Array.isArray(s.liveChannels), 'liveChannels missing');
  (s.liveChannels || []).forEach((ch, i) => {
    for (const k of ['id', 'name', 'shortLabel', 'subtitle']) need(typeof ch[k] === 'string' && ch[k], `liveChannels[${i}].${k} missing`);
    need(isURL(ch.hlsURL), `liveChannels[${i}].hlsURL not an address`);
  });
  need(Array.isArray(s.calendarSources), 'calendarSources missing');
  (s.calendarSources || []).forEach((c, i) => {
    for (const k of ['id', 'label']) need(typeof c[k] === 'string', `calendarSources[${i}].${k} missing`);
    need(ENUMS.calendar.includes(c.type), `calendarSources[${i}].type "${c.type}" unknown`);
    need(isURL(c.url), `calendarSources[${i}].url not an address`);
  });
  (s.bulletinSources || []).forEach((c, i) => need(ENUMS.bulletin.includes(c.type), `bulletinSources[${i}].type "${c.type}" unknown`));
  need(s.vodProvider && typeof s.vodProvider === 'object', 'vodProvider missing');
  if (s.vodProvider) need(ENUMS.vod.includes(s.vodProvider.type), `vodProvider.type "${s.vodProvider.type}" unknown`);
  const w = s.weather || {};
  need(typeof w.displayName === 'string' && typeof w.timeZone === 'string' && Number.isFinite(w.latitude) && Number.isFinite(w.longitude), 'weather incomplete (displayName, latitude, longitude, timeZone)');
  need(s.boardKeywords && typeof s.boardKeywords === 'object' && !Array.isArray(s.boardKeywords)
    && Object.values(s.boardKeywords).every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string')), 'boardKeywords missing (an object of word lists)');
  // Any key ending in URL must be a real address or absent: "" or a bad address fails decoding.
  const walk = (o, path) => {
    if (Array.isArray(o)) return o.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (o && typeof o === 'object') {
      for (const [k, v] of Object.entries(o)) {
        if (/URL$/.test(k) && !isURL(v)) p.push(`${path}${k} is ${JSON.stringify(v)} (must be an address or left out)`);
        else walk(v, `${path}${k}.`);
      }
    }
  };
  walk(s, '');
  return p;
}

export function directoryProblems(doc) {
  const out = [];
  const ids = new Set();
  for (const s of doc.stations || []) {
    if (ids.has(s.id)) out.push({ id: s.id, problems: ['id used twice'] });
    ids.add(s.id);
    const p = appProblems(s);
    if (p.length) out.push({ id: s.id, problems: p });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import('node:fs');
  const file = new URL('../stations.json', import.meta.url);
  const raw = fs.readFileSync(file, 'utf8');
  const doc = JSON.parse(raw);
  if (process.argv.includes('--fix')) {
    doc.stations = doc.stations.map(makeAppSafe);
    const next = JSON.stringify(doc, null, 2) + '\n';
    if (next !== raw) { fs.writeFileSync(file, next); console.log('stations.json: applied safe fixes'); }
  }
  const bad = directoryProblems(doc);
  if (bad.length) {
    console.error(`${bad.length} of ${doc.stations.length} towns would be hidden in the iPhone app:`);
    for (const b of bad) console.error(`- ${b.id}: ${b.problems.join('; ')}`);
    process.exit(1);
  }
  console.log(`All ${doc.stations.length} towns meet the app's contract.`);
}

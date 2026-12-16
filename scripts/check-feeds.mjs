#!/usr/bin/env node
/**
 * check-feeds.mjs — daily feed health check for every town in ./stations.json (runs in the pegaccess-directory job).
 *
 * Checks each live channel (must answer with an HLS playlist) and each town's on-demand feed (must answer and contain
 * videos). Writes a table to the job summary. It exits 1 (so GitHub emails the repo owner) only when a feed is NEWLY
 * broken compared with the last run (--state=<file>, kept between runs by the workflow's cache): a feed that stays
 * down is listed every day but emails once. Without a previous state file every broken feed counts as new.
 * --strict exits 1 whenever anything is broken (the old behaviour).
 *
 * Run: node check-feeds.mjs [--dir=.] [--state=feed-status.json] [--strict]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const DIR = path.resolve((argv.find(a => a.startsWith('--dir=')) || '--dir=.').slice(6));
const STATE = (argv.find(a => a.startsWith('--state=')) || '').slice(8);
const STRICT = argv.includes('--strict');

/** Compares this run's broken feeds (keys) with the last run's: { added, still, fixed }. */
export function compareBroken(previous, current) {
  const prev = new Set(previous || []);
  const cur = new Set(current || []);
  return {
    added: [...cur].filter(k => !prev.has(k)),
    still: [...cur].filter(k => prev.has(k)),
    fixed: [...prev].filter(k => !cur.has(k)),
  };
}

function readState(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(d.broken) ? d.broken.map(String) : null;
  } catch { return null; }
}

async function get(url, headers = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'PEGAccess feed check', ...headers }, signal: AbortSignal.timeout(45000) });
      return { status: res.status, text: await res.text() };
    } catch (e) {
      if (attempt === 2) return { status: 0, text: '', error: e.cause?.code || e.message };
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

// how many videos a feed answer holds, per provider format (null = can't tell)
export function countVideos(type, text) {
  if (/^(youtube|vimeo|viebit)$/.test(type) && !/^\s*\{/.test(text)) return (text.match(/<entry>|<item>/g) || []).length;
  try {
    const d = JSON.parse(text);
    if (Array.isArray(d)) return d.length;
    if (Array.isArray(d.shows)) return Array.isArray(d.vods) ? d.vods.length : 0;   // Cablecast needs include=vod
    if (Array.isArray(d.value)) return d.value.length;
    if (Array.isArray(d.result)) return d.result.length;   // Viebit's /vb/public/vod listing
    return null;
  } catch { return null; }
}

export async function checkStation(st) {
  const rows = [];
  for (const ch of st.liveChannels || []) {
    const r = await get(ch.hlsURL, ch.requestHeaders || {});
    rows.push({ what: `Live: ${ch.name}`, ok: r.status === 200 && r.text.includes('#EXTM3U'), detail: r.error || (r.status === 200 && !r.text.includes('#EXTM3U') ? 'not an HLS playlist' : `HTTP ${r.status}`) });
  }
  const vp = st.vodProvider || {};
  if (vp.type && !/^(none|sampleDemo)$/.test(vp.type)) {
    if (!vp.recentFeedURL) {
      if (vp.type === 'civicClerk') {
        const tenant = vp.tenantSlug || (vp.archiveWebURL || '').match(/https?:\/\/([^.]+)\.portal\.civicclerk\.com/i)?.[1];
        if (!tenant) {
          rows.push({ what: 'On demand (civicClerk)', ok: false, detail: 'missing tenantSlug' });
        } else {
          const r = await get(`https://${tenant}.api.civicclerk.com/v1/Events?$filter=hasMedia%20eq%20true&$orderby=startDateTime%20desc`);
          let n = null;
          try { n = (JSON.parse(r.text).value || []).length; } catch { /* not JSON */ }
          rows.push({
            what: 'On demand (civicClerk)',
            ok: r.status === 200 && n > 0,
            detail: r.error || (r.status !== 200 ? `HTTP ${r.status}` : n > 0 ? `${n} videos` : '0 videos (agenda-only portal)'),
          });
        }
      } else if (vp.type === 'champds' && vp.tenantSlug) {
        const now = new Date();
        const start = new Date(now.getTime() - 365 * 86400000).toISOString().slice(0, 19);
        const end = new Date(now.getTime() + 2 * 86400000).toISOString().slice(0, 19);
        const r = await get(`https://playapi.champds.com/${vp.tenantSlug.toLowerCase()}/archiveGroupDate/1/LOCAL/${start}/${end}`);
        let recorded = null;
        try {
          const arr = JSON.parse(r.text);
          if (Array.isArray(arr)) recorded = arr.filter((e) => (e.EventMediaClassID || 0) > 0 || (e.EventMediaTargetID || 0) > 0).length;
        } catch { /* not JSON */ }
        rows.push({
          what: 'On demand (champds)',
          ok: r.status === 200 && recorded > 0,
          detail: r.error || (r.status !== 200 ? `HTTP ${r.status}` : recorded > 0 ? `${recorded} videos` : '0 recorded videos (agenda-only)'),
        });
      } else if (vp.type === 'townHallStreams' && (vp.archiveWebURL || vp.apiBaseURL)) {
        const probeUrl = vp.archiveWebURL || vp.apiBaseURL;
        const r = await get(probeUrl, vp.requestHeaders || {});
        rows.push({ what: `On demand (${vp.type})`, ok: r.status >= 200 && r.status < 400, detail: r.error || `HTTP ${r.status}` });
      } else {
        rows.push({ what: `On demand (${vp.type})`, ok: false, detail: vp.type === 'telvue' ? 'no list yet: run "Get all videos…" in Studio' : 'no feed address' });
      }
    } else {
      const r = await get(vp.recentFeedURL, vp.requestHeaders || {});
      const n = r.status === 200 ? countVideos(vp.type, r.text) : null;
      rows.push({ what: `On demand (${vp.type})`, ok: r.status === 200 && n !== 0, detail: r.error || (r.status !== 200 ? `HTTP ${r.status}` : n === null ? 'answers' : `${n} videos`) });
    }
    if (vp.archiveFeedURL) {
      const r = await get(vp.archiveFeedURL);
      let n = null; try { n = JSON.parse(r.text).length; } catch { /* not JSON */ }
      rows.push({ what: 'Full archive', ok: r.status === 200 && n > 0, detail: r.error || (r.status !== 200 ? `HTTP ${r.status}` : `${n ?? 'unreadable'} videos`) });
    }
  }
  return rows;
}

const runAsScript = (() => { try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname); } catch { return false; } })();
if (runAsScript) {
  const directory = JSON.parse(fs.readFileSync(path.join(DIR, 'stations.json'), 'utf8'));
  const lines = ['## Feed health', '', '| Town | Feed | Result |', '|---|---|---|'];
  const brokenKeys = [];
  const label = {};
  for (const st of directory.stations || []) {
    for (const r of await checkStation(st)) {
      const key = `${st.id} :: ${r.what}`;
      label[key] = `${st.municipality || st.id}: ${r.what} (${r.detail})`;
      if (!r.ok) brokenKeys.push(key);
      lines.push(`| ${st.municipality || st.id} | ${r.what} | ${r.ok ? '✅' : '❌'} ${r.detail} |`);
      console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${st.id} ${r.what}: ${r.detail}`);
    }
  }
  const previous = STATE ? readState(STATE) : null;
  const { added, still, fixed } = compareBroken(previous || [], brokenKeys);
  const list = (title, keys) => keys.length ? ['', `**${title}:**`, ...keys.map(k => `- ${label[k] || k}`)] : [];
  lines.push('', brokenKeys.length ? `**${brokenKeys.length} broken feed${brokenKeys.length === 1 ? '' : 's'}.**` : 'All feeds answered.');
  if (previous) {
    lines.push(...list('Newly broken since the last check', added), ...list('Still broken', still), ...list('Working again', fixed));
  }
  if (STATE) fs.writeFileSync(STATE, JSON.stringify({ checkedAt: new Date().toISOString(), broken: brokenKeys }, null, 1) + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  const fail = STRICT ? brokenKeys.length > 0 : added.length > 0;
  if (!fail && brokenKeys.length) console.log(`${brokenKeys.length} feed(s) still broken since an earlier run (already reported); not failing the job.`);
  process.exit(fail ? 1 : 0);
}

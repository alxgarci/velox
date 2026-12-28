// A fixed schedule header and channel column. Only the visible rows and the
// current four-hour slice of Plex's EPG are drawn on the TV.
import { h, setText, toggleClass } from '../util/dom.js';
import { timeOfDay } from '../util/format.js';
import { W, H } from '../util/screen.js';
import * as router from '../router.js';
import { liveAirings, liveChannels, liveError, liveImage, liveLineups, liveProgram } from '../plex/livetv.js';
import { LivePlayerScreen } from './liveplayer.js';

const HALF_HOUR = 30 * 60000;
const WINDOW = HALF_HOUR * 6;
const CHUNK = HALF_HOUR * 8;
const ROW_HEIGHT = 88;
const VISIBLE_ROWS = Math.max(1, Math.floor((H - 204) / ROW_HEIGHT));
const GUIDE_WIDTH = W - 420;
const stamp = t => timeOfDay(new Date(t));
const day = t => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const intersects = (p, from, to) => p.start < to && p.end > from;
const matches = (c, a) => (a.channelId && c.id === a.channelId) || (a.gridKey && c.gridKey === a.gridKey)
  || (a.number && String(c.number) === String(a.number)) || (!a.number && a.callSign && c.callSign === a.callSign);
const title = p => p.item.grandparentTitle || p.item.title || 'Untitled programme';

export function LiveTvScreen(server) {
  const el = h('div', 'screen live-guide');
  h('h1', 'live-heading', el).textContent = 'Live TV';
  const date = h('div', 'live-date', el);
  const header = h('div', 'live-hours', el);
  const rowsEl = h('div', 'live-rows', el);
  const nowLine = h('div', 'live-now', el);
  const status = h('div', 'live-guide-status', el);
  const cache = new Map();
  const channelRows = new Map();
  let channels = [];
  let lineupErrors = [];
  let channelIndex = 0;
  let firstRow = 0;
  let at = Date.now();
  let from = Math.floor(at / HALF_HOUR) * HALF_HOUR;
  let focusChannel = true;
  let selected;
  let onTop = false;
  let loading = false;
  let dead = false;
  let wanted = [];
  let requesting = 0;
  const x = t => (t - from) / WINDOW * GUIDE_WIDTH;

  function updateNow() {
    const left = x(Date.now());
    nowLine.style.left = (left + 324) + 'px';
    nowLine.style.display = left >= 0 && left < GUIDE_WIDTH ? '' : 'none';
  }

  function image(parent, path, width, height, className) {
    const src = liveImage(server, path, width, height);
    if (!src) return;
    const img = h('img', className, parent);
    img.alt = '';
    img.onload = () => toggleClass(parent, 'has-image', true);
    img.onerror = () => { if (img.parentNode) img.parentNode.removeChild(img); };
    img.src = src;
  }

  function channelRow(channel) {
    if (channelRows.has(channel)) return channelRows.get(channel);
    const row = h('div', 'live-row');
    const logo = h('div', 'live-channel', row);
    h('span', 'live-channel-number', logo).textContent = channel.number;
    image(logo, channel.thumb, 160, 64, 'live-channel-logo');
    h('span', 'live-channel-name', logo).textContent = channel.title;
    const entry = { row, logo, track: h('div', 'live-programmes', row) };
    channelRows.set(channel, entry);
    return entry;
  }

  function schedule(view) {
    wanted = [];
    const oldest = Math.floor(from / CHUNK) * CHUNK;
    const lineups = [...new Set(view.map(c => c.lineup))];
    lineups.forEach(lineup => {
      for (let start = oldest; start < from + WINDOW; start += CHUNK) {
        const key = lineup.id + ':' + start;
        if (!cache.has(key)) cache.set(key, { key, lineup, start });
        wanted.push(cache.get(key));
      }
    });
    while (cache.size > Math.max(14, wanted.length * 3)) {
      const old = [...cache.values()].find(entry => !entry.pending && !wanted.includes(entry));
      if (!old) break;
      cache.delete(old.key);
    }
    fetchSchedule();
  }

  function fetchSchedule() {
    if (dead || !onTop) return;
    wanted.filter(entry => !entry.pending && !entry.airings && !entry.error).slice(0, Math.max(0, 3 - requesting)).forEach(entry => {
      entry.pending = true;
      requesting++;
      liveAirings(server, entry.lineup, entry.start, entry.start + CHUNK).then(airings => { entry.airings = airings; }, e => { entry.error = e; })
        .then(() => {
          entry.pending = false;
          requesting--;
          if (dead || !onTop) return;
          if (wanted.includes(entry)) render();
          else fetchSchedule();
        });
    });
  }

  function programmes(channel) {
    const unique = new Map();
    wanted.filter(entry => entry.lineup === channel.lineup && entry.airings).forEach(entry => entry.airings.forEach(p => {
      if (matches(channel, p)) unique.set(p.start + ':' + p.end + ':' + p.item.title, p);
    }));
    return [...unique.values()].sort((a, b) => a.start - b.start);
  }

  function render() {
    selected = null;
    if (!channels.length) { nowLine.style.display = 'none'; return; }
    const view = channels.slice(firstRow, firstRow + VISIBLE_ROWS);
    schedule(view);
    setText(date, day(from) + '   ·   ' + (channelIndex + 1) + ' / ' + channels.length + ' channels');
    header.innerHTML = '';
    for (let t = from; t < from + WINDOW; t += HALF_HOUR) {
      const tick = h('span', '', header);
      tick.style.left = x(t) + 'px';
      tick.textContent = stamp(t);
    }
    for (const [channel, entry] of channelRows) {
      if (!view.includes(channel)) { entry.row.remove(); channelRows.delete(channel); }
    }
    view.forEach((channel, i) => {
      const focused = firstRow + i === channelIndex;
      const { row, logo, track } = channelRow(channel);
      if (rowsEl.children[i] !== row) rowsEl.insertBefore(row, rowsEl.children[i] || null);
      toggleClass(logo, 'focus', focused && focusChannel);
      track.innerHTML = '';
      const visible = programmes(channel).filter(p => intersects(p, from, from + WINDOW));
      if (!visible.length && wanted.filter(entry => entry.lineup === channel.lineup).every(entry => entry.airings)) {
        h('span', 'live-no-programmes', track).textContent = 'No programme information';
      }
      visible.forEach(p => {
        const cell = h('div', 'live-programme', track);
        cell.style.left = Math.max(0, x(p.start)) + 'px';
        cell.style.width = Math.max(1, Math.min(GUIDE_WIDTH, x(p.end)) - Math.max(0, x(p.start)) - 3) + 'px';
        h('span', '', cell).textContent = title(p);
        if (p.item.grandparentTitle && p.item.title !== p.item.grandparentTitle) h('small', '', cell).textContent = p.item.title;
        if (focused && !focusChannel && at >= p.start && at < p.end) {
          if (selected) return;
          selected = p;
          toggleClass(cell, 'focus', true);
        }
      });
      if (focused && !focusChannel && !selected) {
        const gap = h('div', 'live-gap focus', track);
        const before = visible.filter(p => p.end <= at).pop();
        const after = visible.find(p => p.start > at);
        const left = Math.max(from, before ? before.end : from, Math.floor(at / HALF_HOUR) * HALF_HOUR);
        const right = Math.min(from + WINDOW, after ? after.start : from + WINDOW, left + HALF_HOUR);
        gap.style.left = x(left) + 'px';
        gap.style.width = Math.max(4, x(right) - x(left) - 3) + 'px';
      }
    });
    updateNow();
    const failed = wanted.find(entry => entry.error);
    setText(status, failed ? 'Guide unavailable · ' + liveError(failed.error) + ' · Press INFO to retry'
      : lineupErrors.length ? 'Some channels are unavailable · ' + liveError(lineupErrors[0])
      : wanted.some(entry => !entry.airings) ? 'Loading programme guide…' : '');
  }

  async function load() {
    if (loading) return;
    loading = true;
    setText(status, 'Loading Plex channels…');
    try {
      const lineups = await liveLineups(server);
      lineupErrors = [];
      const all = await Promise.all(lineups.map(l => liveChannels(server, l, lineups.length === 1).catch(e => {
        lineupErrors.push(e);
        return [];
      })));
      if (dead) return;
      channels = [].concat(...all);
      if (channels.length) render();
      else setText(status, lineupErrors.length ? liveError(lineupErrors[0]) + ' · Press OK to retry'
        : 'No Live TV channels on this Plex server. Check Live TV & DVR in Plex.');
    } catch (e) {
      if (!dead) setText(status, liveError(e) + ' · Press OK to retry');
    } finally { loading = false; }
  }

  function horizontal(direction) {
    if (focusChannel) {
      if (direction < 0) { from -= HALF_HOUR; at = from; }
      focusChannel = false;
      return;
    }
    if (direction < 0 && (at <= from || (selected && selected.start <= from))) { focusChannel = true; return; }
    const entries = programmes(channels[channelIndex]);
    if (direction > 0) at = selected ? selected.end : Math.min(at + HALF_HOUR, (entries.find(p => p.start > at) || {}).start || Infinity);
    else if (selected) at = selected.start - 1;
    else {
      const before = entries.filter(p => p.end <= at).pop();
      at = Math.max(at - HALF_HOUR, before ? before.end - 1 : -Infinity);
    }
    if (at >= from + WINDOW) from += HALF_HOUR;
    if (at < from) from = Math.floor(at / HALF_HOUR) * HALF_HOUR;
    if (at >= from + WINDOW) from = Math.floor(at / HALF_HOUR) * HALF_HOUR - WINDOW + HALF_HOUR;
  }

  const timer = setInterval(() => { if (onTop && channels.length) updateNow(); }, 10000);
  return {
    el, name: 'live-tv',
    onShow() { onTop = true; if (channels.length) render(); else load(); },
    onHide() { onTop = false; },
    destroy() { dead = true; clearInterval(timer); },
    onKey(action) {
      if (action === 'back') return false;
      if (!channels.length) { if (action === 'enter') load(); return true; }
      const channel = channels[channelIndex];
      if (action === 'enter') {
        if (focusChannel) router.push(LivePlayerScreen(server, channel, programmes(channel).find(p => intersects(p, Date.now(), Date.now() + 1))));
        else if (selected) router.push(ProgramScreen(server, channel, selected));
        return true;
      }
      if (action === 'up' || action === 'down') {
        channelIndex = Math.max(0, Math.min(channels.length - 1, channelIndex + (action === 'up' ? -1 : 1)));
        firstRow = Math.max(0, Math.min(firstRow, channelIndex));
        if (channelIndex >= firstRow + VISIBLE_ROWS) firstRow = channelIndex - VISIBLE_ROWS + 1;
      } else if (action === 'left' || action === 'right') horizontal(action === 'left' ? -1 : 1);
      else if (action === 'ff' || action === 'rw') {
        const shift = action === 'ff' ? WINDOW : -WINDOW;
        from += shift;
        at += shift;
        focusChannel = false;
      } else if (action === 'info') {
        if (selected && !wanted.some(entry => entry.error)) { router.push(ProgramScreen(server, channel, selected)); return true; }
        wanted.forEach(entry => { if (entry.error) cache.delete(entry.key); });
      } else return true;
      render();
      return true;
    },
  };
}

function ProgramScreen(server, channel, airing) {
  const el = h('div', 'screen live-detail');
  const art = h('img', 'live-detail-image', el);
  art.alt = '';
  art.onerror = () => { art.style.display = 'none'; };
  const clip = h('div', 'live-detail-clip', el);
  const body = h('div', 'live-detail-body', clip);
  let alive = true;
  function render(item) {
    body.innerHTML = '';
    const episode = item.grandparentTitle && item.title;
    h('h1', '', body).textContent = item.grandparentTitle || item.title || 'Untitled programme';
    if (episode && episode !== item.grandparentTitle) h('h2', '', body).textContent = episode;
    h('div', 'live-detail-time', body).textContent = [channel.title, day(airing.start), stamp(airing.start) + ' – ' + stamp(airing.end)].join('  ·  ');
    if (item.summary || item.tagline) h('p', '', body).textContent = item.summary || item.tagline;
    const tags = name => (Array.isArray(item[name]) ? item[name] : []).map(value => value.tag || value.title).filter(Boolean).join(', ');
    const fields = [
      ['Season', item.parentIndex], ['Episode', item.index], ['Year', item.year], ['First aired', item.originallyAvailableAt],
      ['Duration', Math.round((airing.end - airing.start) / 60000) + ' min'], ['Content rating', item.contentRating],
      ['Audience rating', item.audienceRating], ['Rating', item.rating], ['Genre', tags('Genre')], ['Cast', tags('Role')],
      ['Director', tags('Director')], ['Writer', tags('Writer')], ['Studio', item.studio], ['Country', tags('Country')],
    ];
    const details = h('dl', '', body);
    fields.forEach(([label, value]) => {
      if (value === undefined || value === null || value === '') return;
      h('dt', '', details).textContent = label;
      h('dd', '', details).textContent = value;
    });
    const pictures = Array.isArray(item.Image) ? item.Image : [];
    const picture = pictures.find(p => p.type === 'snapshot') || pictures.find(p => p.type === 'coverPoster');
    const src = liveImage(server, item.thumb || (picture && picture.url) || item.art || item.grandparentThumb, 680, 720);
    if (src && art.getAttribute('src') !== src) { art.style.display = ''; art.src = src; }
    else if (!src) art.style.display = 'none';
  }
  render(airing.item);
  liveProgram(server, channel, airing.item).then(item => { if (alive) render(item); }, () => {});
  return {
    el, name: 'live-programme', destroy() { alive = false; },
    onKey(action) {
      if (action === 'up' || action === 'down') { clip.scrollTop += action === 'up' ? -140 : 140; return true; }
      return action !== 'back';
    },
  };
}

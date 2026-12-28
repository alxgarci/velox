// The server's Live TV & DVR provider supplies the lineup and airings. Tune
// returns a separate temporary session, with its own HLS part and timeline.
import { identity, request, withQuery, HttpError } from './client.js';
import { uuid } from '../util/format.js';
import { connectionKind } from '../util/quality.js';

const list = value => Array.isArray(value) ? value : value ? [value] : [];
const first = value => list(value)[0];
const missing = e => e.status === 404 || e.status === 405;
const localPath = value => typeof value === 'string' && /^\/(?!\/)[^\\]*$/.test(value);
const releasing = new WeakMap();
const get = (server, path, options = {}) => request(server.uri + path, { token: server.token, ...options })
  .then(json => json.MediaContainer || json);

export async function liveLineups(server) {
  const [discovery, dvrs] = await Promise.all([
    server.get('/media/providers'),
    server.get('/livetv/dvrs').catch(e => { if (!missing(e) && e.status !== 403) throw e; return {}; }),
  ]);
  const recorders = list(dvrs.Dvr || dvrs.DVR).filter(dvr => /^\d+$/.test(dvr.key) && !dvr.make);
  const providers = list(discovery.MediaProvider).filter(p => /^tv\.plex\.providers\.epg[.\w-]*:\d+$/.test(p.identifier));
  return providers.map(p => {
    const id = p.identifier.split(':').pop();
    const dvr = recorders.find(d => d.epgIdentifier === p.identifier || (d.lineup && d.lineup === p.lineup))
      || recorders.find(d => String(d.key) === id)
      || (providers.length === 1 && recorders.length === 1 ? recorders[0] : null);
    const grid = list(p.Feature).find(f => f.type === 'grid' && localPath(f.key));
    return { id: p.identifier, dvr: dvr ? dvr.key : id, grid: grid ? grid.key : '/' + p.identifier + '/grid' };
  });
}

export async function liveChannels(server, lineup, single) {
  const response = await server.get('/' + lineup.id + '/lineups/dvr/channels').catch(e => {
    if (!missing(e) || !single) throw e;
    return server.get('/lineups/plex/channels');
  });
  const channels = list(response.Channel || response.Metadata);
  return channels.filter(c => c.enabled !== false && c.enabled !== 0 && c.enabled !== '0').map(c => {
    const id = c.channelIdentifier || c.id || c.key || c.gridKey;
    const number = c.vcn || c.channelVcn || '';
    return { id, gridKey: c.gridKey, callSign: c.callSign, number, title: c.title || c.name || c.callSign || number,
      thumb: c.thumb || c.channelThumb, lineup };
  }).filter(c => c.id && c.title);
}

export async function liveAirings(server, lineup, from, to) {
  const grid = await server.get(lineup.grid, { 'endsAt>': Math.floor(from / 1000), 'beginsAt<': Math.ceil(to / 1000) });
  const items = list(grid.Metadata).concat(...list(grid.Hub).map(hub => list(hub.Metadata)));
  const airings = [];
  items.forEach(item => list(item.Media || item).forEach(media => {
    const start = Number(media.beginsAt) * 1000;
    const end = Number(media.endsAt) * 1000;
    if (!Number.isFinite(start) || !(end > start) || end <= from || start >= to) return;
    airings.push({ item, start, end, channelId: media.channelIdentifier, gridKey: media.gridKey,
      number: media.channelVcn, callSign: media.channelCallSign });
  }));
  return airings;
}

export async function liveProgram(server, channel, item) {
  if (!localPath(item.key) || !item.key.startsWith('/' + channel.lineup.id + '/metadata/')) return item;
  const result = await server.get(item.key);
  return { ...item, ...first(result.Metadata) };
}

export function liveImage(server, path, width, height) {
  if (typeof path !== 'string') return '';
  if (/^https?:\/\//i.test(path)) return path;
  return localPath(path) ? server.image(path, width, height) : '';
}

async function tune(server, channel, id) {
  const endpoint = '/livetv/dvrs/' + encodeURIComponent(channel.lineup.dvr) + '/channels/' + encodeURIComponent(channel.id) + '/tune';
  const result = await get(server, endpoint, { method: 'POST', timeout: 30000, headers: { 'X-Plex-Session-Identifier': id } });
  if (+result.status >= 400) throw new Error(result.message || 'Plex could not tune the channel (HTTP ' + result.status + ').');
  const subscription = first(result.MediaSubscription);
  const operation = first(subscription && subscription.MediaGrabOperation);
  const item = first(result.Metadata) || first(subscription && (subscription.MetadataItem || subscription.Metadata))
    || first(operation && (operation.Metadata || operation.MetadataItem || operation.Video)) || {};
  const media = first(item.Media) || {};
  const part = first(media.Part) || {};
  const partPath = localPath(part.key) && /^\/livetv\/sessions\/[^/]+\//.test(part.key) ? part.key : '';
  const sessionPath = /^(\/livetv\/sessions\/[^/?]+)(?:\/|\?|$)/;
  const match = sessionPath.exec(item.key) || sessionPath.exec(partPath);
  const path = match ? match[1] : media.uuid ? '/livetv/sessions/' + encodeURIComponent(media.uuid) : '';
  if (!path) throw new Error(result.message || 'Plex did not return a live session.');
  return { path, partPath, ratingKey: item.ratingKey, item };
}

export function liveSession(server, channel, forceDirect) {
  const id = uuid();
  const transcode = uuid();
  const headers = { 'X-Plex-Session-Identifier': id };
  let tuned;
  let deciding;
  let closed = false;
  let closing;
  let reporting = Promise.resolve();
  const timeline = (live, state, time) => get(server, '/:/timeline', { headers, timeout: 5000, params: {
    ...headers, key: live.path, ratingKey: live.ratingKey, state, hasMDE: 1,
    time, playbackTime: time, duration: Math.max(time, Number(live.item.duration) || 0),
  } });
  const pending = (releasing.get(server) || Promise.resolve()).then(() => closed ? null : tune(server, channel, id))
    .then(live => { tuned = live; return live; });
  return {
    async url() {
      const live = await pending;
      if (closed || !live) return null;
      const params = { ...identity(), ...headers, 'X-Plex-Token': server.token };
      if (forceDirect) {
        const path = live.partPath || live.path + '/' + encodeURIComponent(id) + '/index.m3u8?offset=-1.000000';
        return withQuery(server.uri + path, params);
      }
      const options = { ...params, 'X-Plex-Platform': 'Generic', path: live.path, session: transcode,
        hasMDE: 1, mediaIndex: 0, partIndex: 0, protocol: 'hls', directPlay: 0, directStream: 1, directStreamAudio: 1,
        location: connectionKind(server.uri) === 'local' ? 'lan' : 'wan', fastSeek: 1, subtitles: 'none', copyts: 0,
        'X-Plex-Incomplete-Segments': 1,
        'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac,ac3,eac3)',
      };
      const url = withQuery(server.uri + '/video/:/transcode/universal/start.m3u8', options);
      deciding = server.transcodeDecision(url);
      const reply = await deciding;
      const decision = reply.MediaContainer || reply;
      if (+decision.generalDecisionCode >= 2000) throw new Error(decision.generalDecisionText || 'Plex refused to convert this channel.');
      return closed ? null : url;
    },
    report(state, time) {
      if (!tuned || closed) return;
      // A slow heartbeat must not arrive after the stopped event.
      reporting = reporting.then(() => closed ? null : timeline(tuned, state, Math.max(0, Math.floor(time) || 0))).catch(() => {});
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = pending.then(async live => {
        if (!live) return;
        await reporting;
        if (deciding) await deciding.catch(() => {});
        await timeline(live, 'stopped', 0).catch(() => {});
        if (deciding) await server.stopTranscode(transcode);
      }).catch(() => {});
      releasing.set(server, closing);
      closing.then(() => { if (releasing.get(server) === closing) releasing.delete(server); });
      return closing;
    },
  };
}

export function liveError(error) {
  if (error.name === 'AbortError') return 'Plex did not respond in time.';
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return 'Plex denied access to Live TV (HTTP ' + error.status + ').';
  return error.message;
}

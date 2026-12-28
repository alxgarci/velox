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

const SESSION_PATH = /^(\/livetv\/sessions\/[\w.-]+)(?:\/|\?|$)/;
const PLAYLIST_PATH = /^\/livetv\/sessions\/[\w.-]+\/[\w.-]+\/index\.m3u8(?:\?|$)/i;
const partOf = media => first(media && media.Part) || {};

function playlist(path) {
  const relative = typeof path === 'string' ? path.replace(/^https?:\/\/[^/]+/i, '') : '';
  return localPath(relative) && PLAYLIST_PATH.test(relative) ? relative : '';
}

async function tune(server, channel, id) {
  const endpoint = '/livetv/dvrs/' + encodeURIComponent(channel.lineup.dvr) + '/channels/' + encodeURIComponent(channel.id) + '/tune';
  const params = { 'X-Plex-Session-Identifier': id };
  const result = await get(server, endpoint, { method: 'POST', timeout: 30000, params, headers: params });
  const sub = first(result.MediaSubscription);
  const operation = first(sub && sub.MediaGrabOperation);
  const items = list(result.Metadata).concat(list(sub && (sub.MetadataItem || sub.Metadata)),
    list(operation && (operation.Metadata || operation.MetadataItem)), list(operation && operation.Video));
  const sources = [].concat(...items.map(item => list(item.Media)));
  const item = items.find(item => SESSION_PATH.test(item.key)) || items[0] || {};
  const media = sources.find(media => playlist(partOf(media).key)) || sources[0] || {};
  const partPath = playlist(partOf(media).key);
  const match = SESSION_PATH.exec(item.key) || SESSION_PATH.exec(partPath);
  const streamId = media.uuid || (sources.find(source => source.uuid) || {}).uuid;
  const path = match ? match[1] : streamId ? '/livetv/sessions/' + encodeURIComponent(streamId) : '';
  // Only release the subscription returned by this tune. A grab operation
  // has a different ID, and recording rules must never be deleted here.
  const key = sub && /^(?:\/media\/subscriptions\/)?([\w-]+)$/.exec(String(sub.key || ''));
  const recording = sub && (+sub.targetLibrarySectionID > 0 || +sub.targetSectionLocationID > 0 || /record/i.test(String(sub.type || '')));
  const subscription = key && !recording ? key[1] : '';
  const error = +result.status >= 400 || !path ? result.message || 'Plex did not return a playable live session.' : '';
  return { path, partPath, ratingKey: item.ratingKey, item, media, subscription, error };
}

function copiesOriginal(media) {
  const streams = list(partOf(media).Stream);
  const copies = value => /^(?:copy|directstream|directplay)$/i.test(value || '');
  return [1, 2].every(type => {
    const kind = streams.filter(stream => +stream.streamType === type);
    const decisions = kind.map(stream => stream.decision).filter(value => value && value !== 'ignore');
    const overall = type === 1 ? media.videoDecision : media.audioDecision;
    return (!overall || copies(overall)) && (decisions.length ? decisions.every(copies) : copies(overall));
  });
}

export function liveSession(server, channel, { forceDirect, maxBitrate, resolution, audioChannels } = {}) {
  const id = uuid();
  const outputs = new Set();
  let transcode = forceDirect ? id : uuid();
  const headers = { 'X-Plex-Session-Identifier': id };
  const location = connectionKind(server.uri) === 'local' ? 'lan' : 'wan';
  let tuned;
  let deciding;
  let closed = false;
  let closing;
  let reporting = Promise.resolve();
  const timeline = (live, state, time) => get(server, '/:/timeline', { headers, timeout: 5000, params: {
    ...headers, key: live.path, ratingKey: live.ratingKey || channel.id, state, hasMDE: 1,
    time, playbackTime: time, duration: Math.max(time, Number(live.item.duration) || 0),
  } });
  const pending = (releasing.get(server) || Promise.resolve()).then(() => closed ? null : tune(server, channel, id))
    .then(live => { tuned = live; return live; });
  return {
    media() { return tuned && tuned.media; },
    canRemux() { return !!(tuned && tuned.path && !tuned.error); },
    async probeMedia() {
      if (!tuned || !tuned.path || closed) return null;
      const reply = await get(server, tuned.path, { headers, params: headers, timeout: 5000 });
      const media = first(first(reply.Metadata)?.Media);
      if (media && !closed) tuned.media = media;
      return media || null;
    },
    async url({ remux = false, refresh = false, audioId, subtitleId } = {}) {
      const live = await pending;
      if (closed || !live) return null;
      if (live.error) throw new Error(live.error);
      if (refresh) transcode = uuid();
      const partId = partOf(live.media).id;
      if (!forceDirect && (subtitleId != null || audioId != null) && /^\d+$/.test(partId)) {
        await request(server.uri + '/library/parts/' + partId, { method: 'PUT', token: server.token, raw: true,
          params: { audioStreamID: audioId, subtitleStreamID: subtitleId, allParts: 0 } });
        if (closed) return null;
      }
      const params = { ...identity(), ...headers, 'X-Plex-Token': server.token };
      const directPlay = forceDirect && !remux;
      const codecs = forceDirect ? 'h264,hevc,mpeg2video&audioCodec=aac,ac3,eac3,mp2' : 'h264&audioCodec=aac,ac3,eac3';
      const extra = ['add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=' + codecs + ')'];
      if (directPlay) extra.push('add-direct-play-profile(type=videoProfile&container=mpegts&videoCodec=' + codecs + '&subtitleCodec=*)');
      if (!forceDirect && audioChannels) extra.push('add-limitation(scope=videoAudioCodec&scopeName=*&type=upperBound&name=audio.channels&value=' + audioChannels + '&replace=true)');
      // Direct playback addresses a consumer created under the tune's session
      // identifier. PMS must register that resource through MDE before HLS.
      const options = { ...params, 'X-Plex-Platform': 'Generic', path: live.path, session: transcode,
        hasMDE: 1, mediaIndex: 0, partIndex: 0, protocol: 'hls', directPlay: directPlay ? 1 : 0, directStream: 1, directStreamAudio: 1,
        location, fastSeek: 1, mediaBufferSize: 102400, subtitles: !forceDirect && subtitleId ? 'burn' : 'none',
        audioStreamID: !forceDirect ? audioId : undefined, copyts: 0, offset: refresh ? -1 : undefined,
        maxVideoBitrate: !forceDirect && maxBitrate ? maxBitrate : undefined,
        videoResolution: !forceDirect && maxBitrate ? resolution : undefined,
        'X-Plex-Incomplete-Segments': 1, 'X-Plex-Client-Profile-Extra': extra.join('+'),
      };
      const url = withQuery(server.uri + '/video/:/transcode/universal/start.m3u8', options);
      outputs.add(transcode);
      deciding = server.transcodeDecision(url);
      const reply = await deciding;
      if (closed) return null;
      const decision = reply.MediaContainer || reply;
      if (+decision.generalDecisionCode >= 2000) throw new Error(decision.generalDecisionText || 'Plex refused to play this channel.');
      const output = first(first(decision.Metadata)?.Media);
      const part = partOf(output);
      const acceptedDirect = directPlay && (/^directplay$/i.test(part.decision || '') || +decision.directPlayDecisionCode === 1000);
      if (acceptedDirect) {
        const path = playlist(part.key) || live.partPath;
        if (!path) throw new Error('Plex did not return a Direct Play playlist for this channel.');
        const directUrl = withQuery(server.uri + path, { ...params, hasMDE: 1, location, 'X-Plex-Incomplete-Segments': 1 });
        const manifest = await request(directUrl, { responseText: true, timeout: 12000,
          headers: { ...headers, Accept: 'application/vnd.apple.mpegurl' } });
        if (!/^\s*#EXTM3U/.test(manifest)) throw new Error('Plex did not return an HLS playlist.');
        return closed ? null : { url: directUrl, mode: 'direct', media: output };
      }
      if (forceDirect && (!output || !copiesOriginal(output))) {
        throw new Error('Plex requires conversion or did not confirm original audio and video for this connection.');
      }
      return { url, mode: forceDirect ? 'remux' : 'auto', media: output };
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
        if (live.path) await timeline(live, 'stopped', 0).catch(() => {});
        await Promise.all([
          ...[...outputs].map(output => server.stopTranscode(output)),
          live.subscription && request(server.uri + '/media/subscriptions/' + encodeURIComponent(live.subscription), {
            method: 'DELETE', token: server.token, timeout: 5000, raw: true,
          }).catch(() => {}),
        ]);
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

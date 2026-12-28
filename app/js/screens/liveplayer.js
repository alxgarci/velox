// Live playback shares Velox's video backend and controls style. Its seek
// range is the rolling HLS window reported by the backend, not a file length.
import { createPlayer } from '../platform/player.js';
import { setScreenSaver } from '../platform/tizen.js';
import { h, setText, toggleClass } from '../util/dom.js';
import { AUDIO_CHANNELS, pref, setPref } from '../util/prefs.js';
import * as store from '../util/store.js';
import { clock } from '../util/format.js';
import { QUALITIES, qualityLabel, streamLimit } from '../util/quality.js';
import { showMenu, relabel } from '../ui/menu.js';
import { applyLook, drawLine, loadLook, lookSummary } from '../player/substyle.js';
import { SubEditorPanel } from './subeditor.js';
import * as icons from '../ui/icons.js';
import * as router from '../router.js';
import { liveError, liveSession } from '../plex/livetv.js';

const BUFFER_SECONDS = 30;
const HEARTBEAT = 10000;
const SLEEP_STEPS = [0, 15, 30, 45, 60, 90];
const OSD_HIDE_MS = 4000;

export function LivePlayerScreen(server, channel, airing) {
  const el = h('div', 'screen player live-player osd-on');
  const stage = h('div', 'player-stage', el);
  const subs = h('div', 'subs', el);
  h('span', 'subs-text', subs);
  const info = h('div', 'player-note hidden', el);
  const osd = h('div', 'osd', el);
  const top = h('div', 'osd-top', osd);
  const heading = h('div', 'osd-text', top);
  h('div', 'osd-title', heading).textContent = channel.title;
  h('div', 'osd-sub', heading).textContent = airing ? airing.item.grandparentTitle || airing.item.title : 'Live TV';
  const bottom = h('div', 'osd-bottom', osd);
  const bar = h('div', 'osd-bar', bottom);
  const fill = h('div', 'osd-fill', bar);
  const times = h('div', 'osd-times', bottom);
  const position = h('span', '', times);
  const mode = h('span', 'osd-info', times);
  h('span', '', times).textContent = 'LIVE';
  const controls = h('div', 'osd-controls', bottom);
  const left = h('div', 'osd-ctl-left', controls);
  const middle = h('div', 'osd-ctl-mid', controls);
  const right = h('div', 'osd-ctl-right', controls);
  const message = h('div', 'live-player-status', el);
  let direct = pref('liveDirectPlay') === 'on';
  let active;
  let release = Promise.resolve();
  let backend;
  let ready = false;
  let paused = false;
  let waiting = false;
  let failed = false;
  let alive = true;
  let generation = 0;
  let attempt = 0;
  let watchdog = 0;
  let hideTimer = 0;
  let visible = true;
  let focus = -1;
  let lastProgress = 0;
  let seekPending = false;
  let hint = '';
  let remuxed = false;
  let quality = 'original';
  let sleepStep = 0;
  let sleepAt = 0;
  let audioCheckedAt = 0;
  let knownAudio = '';
  let subtitleTrack = null;
  let subtitleTimer = 0;
  let subtitleDelay = 0;
  let editor;
  let look = loadLook();
  applyLook(look, subs);

  const buttons = [
    { parent: left, icon: icons.stop, label: 'Stop', run: router.back },
    { parent: middle, icon: icons.skip(-1, pref('skipBack')), label: 'Back', run: () => jump(-pref('skipBack')) },
    { parent: middle, icon: icons.pause, label: 'Pause', run: togglePause },
    { parent: middle, icon: icons.skip(1, pref('skipForward')), label: 'Forward', run: () => jump(pref('skipForward')) },
    { parent: right, icon: icons.gear, label: 'Options', run: options },
  ];
  buttons.forEach(button => { button.el = h('div', 'osd-ctl', button.parent); button.el.title = button.label; button.el.innerHTML = button.icon; });

  function render() {
    toggleClass(el, 'osd-on', visible && !editor);
    buttons.forEach((button, i) => toggleClass(button.el, 'focus', i === focus));
    const icon = paused ? icons.play : icons.pause;
    if (buttons[2].el.innerHTML !== icon) buttons[2].el.innerHTML = icon;
    buttons[2].el.title = paused ? 'Play' : 'Pause';
    const range = ready && backend ? backend.liveRange() : null;
    const time = ready && backend ? backend.time() : 0;
    const fraction = range ? (time - range.start) / (range.end - range.start) : 1;
    fill.style.transform = 'scaleX(' + Math.max(0, Math.min(1, fraction)) + ')';
    setText(position, range && range.end - time > 3000 ? '−' + clock(range.end - time) : '');
    setText(mode, direct ? (remuxed ? 'Direct stream' : 'Direct play') : 'Auto');
    const showInfo = ready && !editor && store.get('playbackInfo', false);
    toggleClass(info, 'hidden', !showInfo);
    if (showInfo) setText(info, streamInfo());
    setText(message, hint || (waiting && ready && !paused ? 'Buffering…' : ''));
  }

  function reveal() {
    visible = true;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!router.hasModal() && ready && !paused) hide(); }, OSD_HIDE_MS);
    render();
  }

  function hide() {
    clearTimeout(hideTimer);
    visible = false;
    focus = -1;
    render();
  }

  function clearSubtitles() {
    clearTimeout(subtitleTimer);
    drawLine(look, subs, '');
  }

  function stop() {
    generation++;
    clearTimeout(watchdog);
    clearSubtitles();
    if (backend) { backend.destroy(); backend = null; }
    if (active) { release = active.close(); active = null; }
    ready = false;
    seekPending = false;
  }

  function fail(reason) {
    stop();
    failed = true;
    waiting = false;
    paused = false;
    focus = -1;
    setScreenSaver(true);
    hint = reason + '  ·  Press OK to retry';
    reveal();
  }

  async function start() {
    stop();
    const mine = generation;
    const current = () => alive && mine === generation;
    waiting = failed = paused = remuxed = false;
    hint = 'Tuning ' + channel.title + '…';
    reveal();
    try {
      await release;
      if (!current()) return;
      const limit = streamLimit(quality, server.uri);
      active = liveSession(server, channel, { forceDirect: direct, maxBitrate: limit.kbps,
        resolution: limit.resolution, audioChannels: Number(pref('audioChannels')) });
      openStream(false);
    } catch (e) { if (current()) fail(liveError(e)); }
  }

  async function openStream(remux, originalError) {
    const mine = generation;
    const opening = ++attempt;
    let hadProgress = false;
    const current = () => alive && mine === generation && opening === attempt;
    const retry = reason => {
      if (!current()) return;
      if (direct && !remux && !hadProgress && active.canRemux()) openStream(true, reason);
      else fail(originalError ? originalError + ' · ' + reason : reason);
    };
    clearTimeout(watchdog);
    if (backend) { backend.destroy(); backend = null; }
    waiting = ready = false;
    remuxed = remux;
    if (remux) { hint = 'Checking whether Plex can stream the original video and audio…'; render(); }
    try {
      const url = await active.url({ remux });
      if (!current() || !url) return;
      backend = createPlayer(stage, {
        onTime(ms) {
          if (!current()) return;
          if (ms > 0) hadProgress = true;
          lastProgress = Date.now();
          checkAudio();
          render();
        },
        onBuffering(on) { if (current()) { waiting = on; render(); } },
        onEnd() { retry('Plex ended the live stream.'); },
        onError(msg) { retry('Playback error: ' + msg); },
        onSubtitle(text, duration) {
          if (!current() || subtitleTrack == null || editor) return;
          clearSubtitles();
          drawLine(look, subs, text);
          subtitleTimer = setTimeout(clearSubtitles, duration || 3000);
        },
      });
      hint = 'Opening live stream…';
      render();
      watchdog = setTimeout(() => retry('The channel did not start in time.'), BUFFER_SECONDS * 1000);
      backend.open(url, { display: pref('displayMode'), bufferTimeout: BUFFER_SECONDS });
      if (!current()) return;
      await backend.prepare();
      if (!current()) return;
      subtitleTrack = null;
      subtitleDelay = 0;
      backend.selectText(null);
      await backend.play();
      if (!current()) return;
      clearTimeout(watchdog);
      ready = true;
      knownAudio = null;
      audioCheckedAt = 0;
      checkAudio();
      hint = '';
      lastProgress = Date.now();
      setScreenSaver(false);
      active.report('playing', backend.time());
      reveal();
    } catch (e) { retry(liveError(e)); }
  }

  async function togglePause() {
    if (!ready) return;
    const mine = generation;
    try {
      if (paused) {
        await backend.play();
        if (mine !== generation) return;
        lastProgress = Date.now();
      } else backend.pause();
      paused = !paused;
      hint = '';
      setScreenSaver(paused);
      active.report(paused ? 'paused' : 'playing', backend.time());
    } catch (e) { if (mine === generation) hint = liveError(e); }
    reveal();
  }

  async function jump(seconds) {
    if (!ready || seekPending) return;
    const range = backend.liveRange();
    if (!range) { hint = 'This stream does not expose a seek window.'; reveal(); return; }
    const mine = generation;
    const seekTo = Math.max(range.start, Math.min(Math.max(range.start, range.end - 500), backend.time() + seconds * 1000));
    seekPending = true;
    try {
      await backend.seek(seekTo);
      if (mine !== generation) return;
      hint = '';
      lastProgress = Date.now();
    } catch (e) { if (mine === generation) hint = 'This position is unavailable in the live buffer.'; }
    finally { if (mine === generation) { seekPending = false; reveal(); } }
  }

  function checkAudio() {
    if (!ready || Date.now() - audioCheckedAt < 2000) return;
    audioCheckedAt = Date.now();
    const tracks = backend.tracks().audio;
    const key = tracks.join(',');
    if (key === knownAudio) return;
    const changed = knownAudio !== null;
    knownAudio = key;
    if (tracks.length) {
      const current = backend.current('AUDIO');
      if (changed || !tracks.includes(current)) backend.selectAudio(tracks.includes(current) ? current : tracks[0]);
    }
  }

  function streamInfo() {
    const media = active && active.media();
    if (!media) return channel.title;
    const part = Array.isArray(media.Part) ? media.Part[0] : media.Part;
    const tracks = part && Array.isArray(part.Stream) ? part.Stream : [];
    const video = tracks.find(track => +track.streamType === 1) || {};
    const audio = tracks.find(track => +track.streamType === 2) || {};
    const height = media.height || video.height;
    const source = [media.videoCodec || video.codec, height && height + 'p', media.audioCodec || audio.codec]
      .filter(Boolean).join(' · ').toUpperCase();
    return [channel.title, source && 'Source: ' + source, direct ? (remuxed ? 'Direct stream' : 'Direct play') : 'Auto'].filter(Boolean).join('  ·  ');
  }

  function chooseTrack(type) {
    if (!ready) return;
    const isAudio = type === 'AUDIO';
    const tracks = backend.tracks()[isAudio ? 'audio' : 'text'];
    const current = isAudio ? backend.current(type) : subtitleTrack;
    const select = track => {
      if (!ready) return;
      if (isAudio) {
        if (!backend.selectAudio(track)) { hint = 'This audio track is unavailable.'; reveal(); }
      } else if (backend.selectText(track)) {
        subtitleTrack = track;
        clearSubtitles();
      }
    };
    const items = tracks.map((track, i) => ({ label: (isAudio ? 'Audio track ' : 'Subtitle ') + (i + 1), on: track === current, run: () => select(track) }));
    if (!isAudio) items.unshift({ label: 'Off', on: current == null, run: () => select(null) });
    showMenu({ title: isAudio ? 'Audio tracks' : 'Subtitles', onClose: reveal, items });
  }

  function editLook() {
    editor = SubEditorPanel({ container: el, onChange: () => {
      look = loadLook();
      applyLook(look, subs);
      drawLine(look, subs, 'Subtitles will look like this');
    }, onClose: () => {
      editor.destroy();
      editor = null;
      clearSubtitles();
      options();
    } });
    clearSubtitles();
    drawLine(look, subs, 'Subtitles will look like this');
    render();
  }

  function options() {
    reveal();
    const item = (label, value, pick) => ({ label: label + (value ? ': ' + value : ''), run: pick });
    const toggle = (label, value, step) => {
      const row = { label: label + ': ' + value(), stay: true };
      row.adjust = dir => { step(dir); relabel(row, label + ': ' + value()); };
      row.run = () => row.adjust(1);
      return row;
    };
    const choose = (title, values, current, pick) => showMenu({ title, onClose: reveal,
      items: values.map(([id, label]) => ({ label, on: current === id, run: () => { if (id !== current) pick(id); } })) });
    const tracks = ready && backend ? backend.tracks() : { audio: [], text: [] };
    const rows = [
      { heading: 'Playback' },
      { icon: icons.tv, label: 'Force direct play: ' + (direct ? 'On' : 'Off'), run: () => { direct = !direct; start(); } },
      ...(!direct ? [item('Quality', qualityLabel(quality), () => choose('Quality', QUALITIES.map(q => [q.id, q.label]), quality, q => { quality = q; start(); }))] : []),
      item('Stream info', '', () => showMenu({ title: 'Stream info', subtitle: streamInfo(), onClose: reveal, items: [{ label: 'OK', run: () => {} }] })),
      toggle('Playback info', () => store.get('playbackInfo', false) ? 'On' : 'Off', () => { store.set('playbackInfo', !store.get('playbackInfo', false)); render(); }),
      toggle('Sleep timer', () => sleepAt ? Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000)) + ' min left' : 'Off', dir => {
        sleepStep = (sleepStep + dir + SLEEP_STEPS.length) % SLEEP_STEPS.length;
        sleepAt = sleepStep ? Date.now() + SLEEP_STEPS[sleepStep] * 60000 : 0;
      }),
      ...(!direct ? [item('Audio channels', AUDIO_CHANNELS[pref('audioChannels')], () => choose('Audio channels',
        Object.entries(AUDIO_CHANNELS).reverse(), String(pref('audioChannels')), value => { setPref('audioChannels', value); start(); }))] : []),
      ...(tracks.audio.length ? [item('Audio tracks', '', () => chooseTrack('AUDIO'))] : []),
      toggle('Display', () => pref('displayMode') === 'stretch' ? 'Stretch' : 'Fit', () => {
        setPref('displayMode', pref('displayMode') === 'stretch' ? 'fit' : 'stretch');
        if (backend) backend.setDisplay(pref('displayMode'));
      }),
      { heading: 'Subtitles' },
      ...(tracks.text.length ? [item('Subtitles', subtitleTrack == null ? 'Off' : 'On', () => chooseTrack('TEXT'))] : []),
      item('Subtitle look', lookSummary(), editLook),
    ];
    if (subtitleTrack != null) rows.push(toggle('Sync', () => (subtitleDelay / 1000).toFixed(2) + ' s', dir => {
      subtitleDelay += dir * 250;
      if (backend) backend.setSubtitleDelay(subtitleDelay);
    }));
    showMenu({ title: 'Live TV options', onClose: reveal, items: rows });
  }

  const heartbeat = setInterval(() => {
    if (ready) active.report(paused ? 'paused' : 'playing', backend.time());
  }, HEARTBEAT);
  const checkPlayback = setInterval(() => {
    if (sleepAt && Date.now() >= sleepAt && !router.hasModal() && !editor) { router.back(); return; }
    if (ready && !paused && !document.hidden && Date.now() - lastProgress > BUFFER_SECONDS * 1000) fail('No video received from the channel.');
  }, 1000);

  return {
    el, name: 'player',
    onShow() { document.documentElement.classList.add('playing'); start(); },
    destroy() {
      alive = false;
      clearInterval(heartbeat);
      clearInterval(checkPlayback);
      clearTimeout(hideTimer);
      if (editor) editor.destroy();
      stop();
      document.documentElement.classList.remove('playing');
      setScreenSaver(true);
    },
    onKey(action) {
      if (editor) return editor.key(action);
      switch (action) {
        case 'back': if (visible && ready) hide(); else router.back(); return true;
        case 'stop': router.back(); return true;
        case 'playpause': case 'pause': case 'play':
          if ((action === 'pause' && paused) || (action === 'play' && ready && !paused)) return true;
          if (failed) start(); else togglePause(); return true;
        case 'rw': jump(-pref('skipBack')); return true;
        case 'ff': jump(pref('skipForward')); return true;
        case 'down':
          if (focus < 0) focus = failed ? buttons.length - 1 : 2;
          reveal(); return true;
        case 'up': focus = -1; reveal(); return true;
        case 'info': reveal(); return true;
        case 'left': case 'right':
          if (visible && focus >= 0) { focus = Math.max(0, Math.min(buttons.length - 1, focus + (action === 'left' ? -1 : 1))); reveal(); }
          else jump(action === 'left' ? -pref('skipBack') : pref('skipForward'));
          return true;
        case 'enter':
          if (visible && focus === buttons.length - 1) options();
          else if (failed) start();
          else if (visible && focus >= 0) buttons[focus].run();
          else if (visible || paused) togglePause();
          else reveal();
          return true;
        case 'menu': options(); return true;
      }
      return true;
    },
  };
}

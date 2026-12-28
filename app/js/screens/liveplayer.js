// Live playback shares Velox's video backend and controls style. Its seek
// range is the rolling HLS window reported by the backend, not a file length.
import { createPlayer } from '../platform/player.js';
import { setScreenSaver } from '../platform/tizen.js';
import { h, setText, toggleClass } from '../util/dom.js';
import { AUDIO_CHANNELS, pref, setPref } from '../util/prefs.js';
import * as store from '../util/store.js';
import { clock } from '../util/format.js';
import { QUALITIES, qualityLabel, streamLimit } from '../util/quality.js';
import { showMenu } from '../ui/menu.js';
import { renderPlayerPanel } from '../ui/playerpanel.js';
import { applyLook, drawLine, loadLook, lookSummary } from '../player/substyle.js';
import { SubEditorPanel } from './subeditor.js';
import * as icons from '../ui/icons.js';
import * as router from '../router.js';
import { liveError, liveSession } from '../plex/livetv.js';

const BUFFER_SECONDS = 30;
const HEARTBEAT = 10000;
const SLEEP_STEPS = [0, 15, 30, 45, 60, 90];
const OSD_HIDE_MS = 4000;
const AUDIO_RECHECK_MS = 4000;
const AUDIO_RETUNE_MS = 25000;
const AUDIO_WATCH_MS = 60000;
const asList = value => Array.isArray(value) ? value : value ? [value] : [];
const streams = (media, type) => asList(asList(media && media.Part)[0]?.Stream).filter(track => +track.streamType === type);
const audioSignature = media => streams(media, 2).map(track => [track.index, track.codec, track.channels, track.samplingRate].join(':')).join(',');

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
  const panel = h('div', 'tracks hidden', el);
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
  let audioSince = 0;
  let audioProbeAt = 0;
  let audioProbePending = false;
  let audioRecovery = 0;
  let sourceAudio = '';
  let outputMedia;
  let audioId;
  let subtitleId;
  let subtitleTrack = null;
  let subtitleTimer = 0;
  let subtitleDelay = 0;
  let editor;
  let panelMode = '';
  let panelIndex = [1];
  let panelCol = 0;
  let look = loadLook();
  applyLook(look, subs);

  const buttons = [
    { parent: left, icon: icons.stop, label: 'Stop', run: router.back },
    { parent: middle, icon: icons.skip(-1, pref('skipBack')), label: 'Back', run: () => jump(-pref('skipBack')) },
    { parent: middle, icon: icons.pause, label: 'Pause', run: togglePause },
    { parent: middle, icon: icons.skip(1, pref('skipForward')), label: 'Forward', run: () => jump(pref('skipForward')) },
    { parent: right, icon: icons.subtitles, label: 'Audio & Subtitles', run: openTracks },
    { parent: right, icon: icons.gear, label: 'Options', run: options },
  ];
  buttons.forEach(button => { button.el = h('div', 'osd-ctl', button.parent); button.el.title = button.label; button.el.innerHTML = button.icon; });

  function render() {
    toggleClass(el, 'osd-on', visible && !editor && !panelMode);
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

  async function start({ recovering = false } = {}) {
    stop();
    const mine = generation;
    const current = () => alive && mine === generation;
    waiting = failed = paused = remuxed = false;
    if (!recovering) { audioRecovery = 0; audioId = subtitleId = undefined; }
    audioSince = 0;
    audioProbePending = false;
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

  async function openStream(remux, originalError, refresh = false) {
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
      const stream = await active.url({ remux, refresh, audioId, subtitleId });
      if (!current() || !stream) return;
      remuxed = stream.mode === 'remux';
      outputMedia = stream.media;
      sourceAudio = audioSignature(active.media());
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
      backend.open(stream.url, { display: pref('displayMode'), bufferTimeout: BUFFER_SECONDS });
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
      if (!audioSince) audioSince = Date.now();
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
    if (panelMode === 'tracks') drawPanel();
    if (tracks.length) {
      const current = backend.current('AUDIO');
      if (changed || !tracks.includes(current)) backend.selectAudio(tracks.includes(current) ? current : tracks[0]);
    }
  }

  function streamInfo() {
    const media = active && active.media();
    if (!media) return channel.title;
    const video = streams(media, 1)[0] || {};
    const audio = streams(media, 2)[0] || {};
    const height = media.height || video.height;
    const source = [media.videoCodec || video.codec, height && height + 'p', media.audioCodec || audio.codec]
      .filter(Boolean).join(' · ').toUpperCase();
    return [channel.title, source && 'Source: ' + source, direct ? (remuxed ? 'Direct stream' : 'Direct play') : 'Auto'].filter(Boolean).join('  ·  ');
  }

  function trackLists() {
    const audio = [], text = [{ label: 'Off', on: subtitleTrack == null && !subtitleId, run: () => selectSubtitle(null) }];
    if (!ready || !backend) return [audio, text];
    const native = backend.tracks();
    const source = active.media();
    const plexAudio = streams(source, 2).filter(track => track.id != null);
    const plexText = streams(source, 3).filter(track => track.id != null);
    const label = (track, fallback) => (track && (track.displayTitle || track.language || track.title)) || fallback;
    if (!direct && plexAudio.length > native.audio.length) {
      plexAudio.forEach((track, i) => audio.push({ label: label(track, 'Audio track ' + (i + 1)),
        on: audioId != null ? audioId === track.id : !!track.selected || (i === 0 && !plexAudio.some(t => t.selected)),
        run: () => { audioId = track.id; openStream(false, null, true); } }));
    } else {
      const current = backend.current('AUDIO');
      const metadata = streams(outputMedia, 2);
      native.audio.forEach((id, i) => audio.push({ label: label(metadata[i] || plexAudio[i], 'Audio track ' + (i + 1)), on: id === current,
        run: () => { if (!backend.selectAudio(id)) hint = 'This audio track is unavailable.'; } }));
    }
    native.text.forEach((id, i) => text.push({ label: label(plexText[i], 'Subtitle ' + (i + 1)), on: id === subtitleTrack,
      run: () => selectSubtitle(id) }));
    if (!direct && !native.text.length && /^\d+$/.test(asList(source?.Part)[0]?.id)) {
      plexText.forEach((track, i) => text.push({ label: label(track, 'Subtitle ' + (i + 1)), on: subtitleId === track.id,
        run: () => { subtitleId = track.id; openStream(false, null, true); } }));
    }
    return [audio, text];
  }

  function selectSubtitle(id) {
    if (!ready || !backend) return;
    if (id == null && subtitleId) {
      subtitleId = 0;
      openStream(false, null, true);
    } else if (backend.selectText(id)) {
      subtitleTrack = id;
      clearSubtitles();
    } else if (id != null) {
      hint = 'This subtitle track is unavailable.';
    }
  }

  function editLook() {
    panel.classList.add('hidden');
    toggleClass(el, 'side-on', false);
    editor = SubEditorPanel({ container: el, onChange: () => {
      look = loadLook();
      applyLook(look, subs);
      drawLine(look, subs, 'Subtitles will look like this');
    }, onClose: () => {
      editor.destroy();
      editor = null;
      clearSubtitles();
      showPanel();
    } });
    clearSubtitles();
    drawLine(look, subs, 'Subtitles will look like this');
  }

  function optionRows() {
    const choose = (title, values, current, pick) => showMenu({ title,
      items: values.map(([id, label]) => ({ label, on: current === id, run: () => {
        if (id !== current) pick(id);
        if (panelMode) drawPanel();
      } })) });
    const cycle = (values, value, dir) => values[(values.indexOf(value) + dir + values.length) % values.length];
    const rows = [
      { heading: 'Playback' },
      { label: 'Quality', value: qualityLabel(quality), pick: direct ? undefined : () => choose('Quality',
        QUALITIES.map(q => [q.id, q.label]), quality, q => { quality = q; start(); }) },
      { label: 'Force direct play', value: direct ? 'On' : 'Off', step: () => { direct = !direct; start(); } },
      { label: 'Stream info', value: '', pick: () => showMenu({ title: 'Stream info', subtitle: streamInfo(), items: [{ label: 'OK', run: () => {} }] }) },
      { label: 'Playback info', value: store.get('playbackInfo', false) ? 'On' : 'Off',
        step: () => { store.set('playbackInfo', !store.get('playbackInfo', false)); render(); } },
      { label: 'Sleep timer', value: sleepAt ? Math.max(1, Math.ceil((sleepAt - Date.now()) / 60000)) + ' min left' : 'Off', step: dir => {
        sleepStep = (sleepStep + dir + SLEEP_STEPS.length) % SLEEP_STEPS.length;
        sleepAt = sleepStep ? Date.now() + SLEEP_STEPS[sleepStep] * 60000 : 0;
      } },
      { label: 'Audio channels', value: AUDIO_CHANNELS[pref('audioChannels')], step: direct ? undefined : dir => {
        setPref('audioChannels', cycle(['original', '6', '2'], String(pref('audioChannels')), dir));
        start();
      } },
      { label: 'Display', value: pref('displayMode') === 'stretch' ? 'Stretch' : 'Fit', step: () => {
        setPref('displayMode', pref('displayMode') === 'stretch' ? 'fit' : 'stretch');
        if (backend) backend.setDisplay(pref('displayMode'));
      } },
      { heading: 'Subtitles' },
      { label: 'Subtitle look', value: lookSummary(), pick: editLook },
    ].filter(row => row.heading || row.step || row.pick);
    if (subtitleTrack != null) {
      const delay = value => { subtitleDelay = value; if (backend) backend.setSubtitleDelay(value); };
      rows.push({ label: 'Sync', value: (subtitleDelay / 1000).toFixed(2) + ' s',
        step: dir => delay(subtitleDelay + dir * 250), reset: () => delay(0) });
    }
    return rows;
  }

  function panelLists() {
    if (panelMode === 'options') return [optionRows()];
    const lists = trackLists();
    if (!lists[0].length) lists[0].push({ label: ready ? 'No audio tracks available yet' : 'Waiting for the channel…', status: true });
    return lists;
  }

  function drawPanel(focusedLabel) {
    if (!panelMode || editor) return;
    const heads = panelMode === 'options' ? [{ name: 'Options', icon: icons.gear }]
      : [{ name: 'Audio', icon: icons.audio }, { name: 'Subtitles', icon: icons.subtitles }];
    const lists = panelLists();
    if (focusedLabel && panelMode === 'options') {
      const next = lists[0].findIndex(row => row.label === focusedLabel);
      if (next >= 0) panelIndex[0] = next;
    }
    panelIndex = lists.map((rows, i) => Math.min(panelIndex[i], rows.length - 1));
    renderPlayerPanel(panel, { mode: panelMode, heads, lists, index: panelIndex, col: panelCol });
  }

  function showPanel() {
    hide();
    drawPanel();
    toggleClass(panel, 'hidden', false);
    toggleClass(el, 'side-on', true);
    toggleClass(el, 'side-wide', panelMode === 'tracks');
  }

  function options() {
    panelMode = 'options';
    panelCol = 0;
    panelIndex = [1];
    showPanel();
  }

  function openTracks() {
    panelMode = 'tracks';
    panelCol = 0;
    panelIndex = trackLists().map(list => Math.max(0, list.findIndex(row => row.on)));
    showPanel();
  }

  function closePanel() {
    panelMode = '';
    toggleClass(panel, 'hidden', true);
    toggleClass(el, 'side-on', false);
    toggleClass(el, 'side-wide', false);
    hide();
  }

  function panelKey(action) {
    if (action === 'back') { closePanel(); return true; }
    if (action === 'stop') { router.back(); return true; }
    const lists = panelLists();
    const list = lists[panelCol];
    const index = panelIndex[panelCol];
    const row = list[index];
    if (action === 'up' || action === 'down') {
      const dir = action === 'up' ? -1 : 1;
      let next = index + dir;
      while (list[next] && list[next].heading) next += dir;
      if (list[next]) panelIndex[panelCol] = next;
    } else if (panelMode === 'tracks') {
      if (action === 'left' || action === 'right') panelCol = action === 'left' ? 0 : 1;
      if (action === 'enter' && row && row.run) { closePanel(); row.run(); render(); }
    } else if (row && (action === 'left' || action === 'right' || action === 'enter')) {
      if (row.pick) row.pick();
      else if (action === 'enter' && row.reset) row.reset();
      else if (row.step) row.step(action === 'left' ? -1 : 1);
    }
    drawPanel(panelMode === 'options' && ['left', 'right', 'enter'].includes(action) && row && row.label);
    return true;
  }

  async function recoverAudio() {
    const now = Date.now();
    const elapsed = now - audioSince;
    if (!ready || direct || paused || editor || audioRecovery >= 2 || audioProbePending || elapsed > AUDIO_WATCH_MS || now - audioProbeAt < AUDIO_RECHECK_MS) return;
    audioProbeAt = now;
    audioProbePending = true;
    const mine = generation;
    const opening = attempt;
    try {
      const media = await active.probeMedia().catch(() => null);
      if (mine !== generation || attempt !== opening || !ready || paused) return;
      const signature = audioSignature(media);
      const nativeMissing = !backend.tracks().audio.length;
      const newSource = signature && signature !== sourceAudio;
      if (signature && (newSource || (nativeMissing && !audioSignature(outputMedia) && elapsed >= 8000)) && audioRecovery === 0) {
        audioRecovery = 1;
        hint = 'Opening the channel’s audio…';
        openStream(false, null, true);
      } else if (nativeMissing && (!sourceAudio || !audioSignature(outputMedia)) && elapsed >= AUDIO_RETUNE_MS) {
        // The DVR capture itself can have been opened before the audio PID
        // existed. A fresh tune is the same recovery as changing Audio channels.
        audioRecovery = 2;
        start({ recovering: true });
      }
    } finally { if (mine === generation) audioProbePending = false; }
  }

  const heartbeat = setInterval(() => {
    if (ready) active.report(paused ? 'paused' : 'playing', backend.time());
  }, HEARTBEAT);
  const checkPlayback = setInterval(() => {
    if (sleepAt && Date.now() >= sleepAt && !router.hasModal() && !editor && !panelMode) { router.back(); return; }
    if (ready && !paused && !document.hidden && Date.now() - lastProgress > BUFFER_SECONDS * 1000) fail('No video received from the channel.');
    else if (!document.hidden) recoverAudio();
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
      if (panelMode) return panelKey(action);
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

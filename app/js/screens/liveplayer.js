// Live playback shares Velox's video backend and controls style. Its seek
// range is the rolling HLS window reported by the backend, not a file length.
import { createPlayer } from '../platform/player.js';
import { setScreenSaver } from '../platform/tizen.js';
import { h, setText, toggleClass } from '../util/dom.js';
import { pref } from '../util/prefs.js';
import { clock } from '../util/format.js';
import { showMenu } from '../ui/menu.js';
import * as icons from '../ui/icons.js';
import * as router from '../router.js';
import { liveError, liveSession } from '../plex/livetv.js';

const BUFFER_SECONDS = 30;
const HEARTBEAT = 10000;

export function LivePlayerScreen(server, channel, airing) {
  const el = h('div', 'screen player live-player osd-on');
  const stage = h('div', 'player-stage', el);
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
  let watchdog = 0;
  let hideTimer = 0;
  let visible = true;
  let focus = 2;
  let lastProgress = 0;
  let seekPending = false;
  let hint = '';

  const buttons = [
    { parent: left, icon: icons.stop, label: 'Stop', run: router.back },
    { parent: middle, icon: icons.skip(-1, pref('skipBack')), label: 'Back', run: () => jump(-pref('skipBack')) },
    { parent: middle, icon: icons.pause, label: 'Pause', run: togglePause },
    { parent: middle, icon: icons.skip(1, pref('skipForward')), label: 'Forward', run: () => jump(pref('skipForward')) },
    { parent: right, icon: icons.gear, label: 'Options', run: options },
  ];
  buttons.forEach(button => { button.el = h('div', 'osd-ctl', button.parent); button.el.title = button.label; button.el.innerHTML = button.icon; });

  function render() {
    toggleClass(el, 'osd-on', visible || paused || failed || !ready);
    buttons.forEach((button, i) => toggleClass(button.el, 'focus', i === focus));
    const icon = paused ? icons.play : icons.pause;
    if (buttons[2].el.innerHTML !== icon) buttons[2].el.innerHTML = icon;
    buttons[2].el.title = paused ? 'Play' : 'Pause';
    const range = ready && backend ? backend.liveRange() : null;
    const time = ready && backend ? backend.time() : 0;
    const fraction = range ? (time - range.start) / (range.end - range.start) : 1;
    fill.style.transform = 'scaleX(' + Math.max(0, Math.min(1, fraction)) + ')';
    setText(position, range && range.end - time > 3000 ? '−' + clock(range.end - time) : '');
    setText(mode, direct ? 'Direct play' : 'Auto');
    setText(message, hint || (waiting && ready && !paused ? 'Buffering…' : ''));
  }

  function reveal() {
    visible = true;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => { if (!router.hasModal()) { visible = false; render(); } }, 5000);
    render();
  }

  function stop() {
    generation++;
    clearTimeout(watchdog);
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
    setScreenSaver(true);
    hint = reason + '  ·  Press OK to retry';
    reveal();
  }

  async function start() {
    stop();
    const mine = generation;
    const current = () => alive && mine === generation;
    waiting = failed = paused = false;
    hint = 'Tuning ' + channel.title + '…';
    reveal();
    try {
      await release;
      if (!current()) return;
      active = liveSession(server, channel, direct);
      const url = await active.url();
      if (!current() || !url) return;
      backend = createPlayer(stage, {
        onTime() { if (current()) { lastProgress = Date.now(); render(); } },
        onBuffering(on) { if (current()) { waiting = on; render(); } },
        onEnd() { if (current()) fail('Plex ended the live stream.'); },
        onError(msg) { if (current()) fail('Playback error: ' + msg); },
        onSubtitle() {},
      });
      hint = 'Opening live stream…';
      render();
      watchdog = setTimeout(() => { if (current()) fail('The channel did not start in time.'); }, BUFFER_SECONDS * 1000);
      backend.open(url, { display: pref('displayMode'), bufferTimeout: BUFFER_SECONDS });
      if (!current()) return;
      await backend.prepare();
      if (!current()) return;
      backend.selectText(null);
      await backend.play();
      if (!current()) return;
      clearTimeout(watchdog);
      ready = true;
      hint = '';
      lastProgress = Date.now();
      setScreenSaver(false);
      active.report('playing', backend.time());
      reveal();
    } catch (e) { if (current()) fail(liveError(e)); }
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

  function options() {
    showMenu({ title: 'Live TV options', onClose: reveal, items: [
      { icon: icons.tv, label: 'Force direct play: ' + (direct ? 'On' : 'Off'), run: () => { direct = !direct; start(); } },
    ] });
  }

  const heartbeat = setInterval(() => {
    if (ready) active.report(paused ? 'paused' : 'playing', backend.time());
  }, HEARTBEAT);
  const checkPlayback = setInterval(() => {
    if (ready && !paused && !document.hidden && Date.now() - lastProgress > BUFFER_SECONDS * 1000) fail('No video received from the channel.');
  }, 1000);

  return {
    el, name: 'player',
    onShow() { start(); },
    destroy() {
      alive = false;
      clearInterval(heartbeat);
      clearInterval(checkPlayback);
      clearTimeout(hideTimer);
      stop();
      setScreenSaver(true);
    },
    onKey(action) {
      switch (action) {
        case 'back': case 'stop': router.back(); return true;
        case 'playpause': case 'pause': case 'play':
          if ((action === 'pause' && paused) || (action === 'play' && ready && !paused)) return true;
          if (failed) start(); else togglePause(); return true;
        case 'rw': jump(-pref('skipBack')); return true;
        case 'ff': jump(pref('skipForward')); return true;
        case 'down': focus = buttons.length - 1; reveal(); return true;
        case 'up': reveal(); return true;
        case 'left': case 'right':
          if (visible) { focus = Math.max(0, Math.min(buttons.length - 1, focus + (action === 'left' ? -1 : 1))); reveal(); }
          else jump(action === 'left' ? -pref('skipBack') : pref('skipForward'));
          return true;
        case 'enter':
          if (visible && focus === buttons.length - 1) options();
          else if (failed) start();
          else if (visible) buttons[focus].run();
          else reveal();
          return true;
        case 'menu': options(); return true;
      }
      return true;
    },
  };
}

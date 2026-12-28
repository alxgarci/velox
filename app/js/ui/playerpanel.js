// The playback settings and track panels shared by library and live video.
import { h, toggleClass } from '../util/dom.js';

const PANEL_ROWS = 11;

export function renderPlayerPanel(panel, { mode, heads, lists, index, col: selectedColumn }) {
  panel.innerHTML = '';
  toggleClass(panel, 'searching', mode === 'search');
  toggleClass(panel, 'options', mode === 'options');
  heads.forEach((head, c) => {
    const col = h('div', 'tracks-col', panel);
    const headEl = h('div', 'tracks-head', col);
    headEl.innerHTML = head.icon;
    h('span', '', headEl).textContent = head.name;
    // Long lists scroll: show a window of rows around the focused one.
    const list = lists[c];
    const first = Math.max(0, Math.min(index[c] - (PANEL_ROWS >> 1), list.length - PANEL_ROWS));
    list.slice(first, first + PANEL_ROWS).forEach((opt, j) => {
      const i = first + j;
      if (opt.heading) { h('div', 'tracks-group', col).textContent = opt.heading; return; }
      const row = h('div', 'tracks-opt', col);
      if (opt.step || opt.pick) {
        h('span', 'opt-label', row).textContent = opt.label;
        h('span', 'opt-value', row).textContent = opt.value;
      } else {
        row.textContent = opt.label;
      }
      toggleClass(row, 'on', !!opt.on);
      toggleClass(row, 'picks', !!opt.pick && !opt.step);
      toggleClass(row, 'status', !!opt.status);
      toggleClass(row, 'focus', c === selectedColumn && i === index[c]);
    });
  });
  const focused = lists[selectedColumn][index[selectedColumn]] || {};
  h('div', 'tracks-hint', panel).textContent = mode === 'options' ? (focused.reset ? '◀ Earlier   ▶ Later   OK Reset' : focused.pick ? 'OK Choose' : '◀ ▶ Change   OK Next') + '   Back Close'
    : mode === 'search' ? '◀ ▶ Column   OK Choose   Back Return'
      : '◀ ▶ Audio / Subtitles   OK Choose   Back Close';
}

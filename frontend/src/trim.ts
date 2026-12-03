// Choosing the part of a recording to transcribe, before it's transcribed.
// How loud it is throughout is drawn across the page, so the talking stands
// out from the silence around it; handles at either end mark where to start
// and stop, and a player finds those places by ear.

import { api } from './api.js';
import { ui } from './dom.js';
import { duration, offset } from './format.js';
import { icon } from './icons.js';
import { renderAll } from './render.js';
import { jobFor, store } from './state.js';
import { act } from './toast.js';
import type { Session } from './types.js';

const MIN_PART_S = 1;
const BAR_PX = 3; // each bar of the drawing, and the gap after it
const GRAB_PX = 10; // how near a handle a press picks it up

interface Trim {
  id: string;
  length: number; // seconds; 0 until known
  start: number;
  end: number;
  levels: number[] | null; // 0 (silence) to 1, evenly across the recording
  fetching: boolean;
  playable: boolean;
}

let trim: Trim | null = null;
let drawn = ''; // what the bars were last drawn for
let dragging: 'start' | 'end' | null = null;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/** "1:05:00", "65:00" or "3900" as seconds; null if it isn't a time. */
function parseTime(text: string): number | null {
  const parts = text.trim().split(':');
  if (parts.length > 3 || !parts.every((p) => /^\d+(\.\d+)?$/.test(p)))
    return null;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

/** Show the trimming panel for a recording that's waiting to be started. */
export function renderTrim(): void {
  const session = store.shown;
  const job = jobFor(session?.id);
  const waiting = !!session?.source && job?.state === 'ready';
  ui.trim.hidden = !waiting;
  if (!session || !job || !waiting) {
    if (trim) close();
    return;
  }
  if (trim?.id !== session.id) open(session);
  const current = trim!;
  if (!current.levels && job.has_levels && !current.fetching)
    void loadLevels(current);
  render();
}

function open(session: Session): void {
  close();
  const source = session.source!;
  const length = source.duration ?? 0;
  trim = {
    id: session.id,
    length,
    start: source.start,
    end: source.end ?? length,
    levels: null,
    fetching: false,
    playable: true,
  };
  drawn = '';
  ui.trimAudio.src = `/api/files/${session.id}/audio`;
}

function close(): void {
  ui.trimAudio.pause();
  ui.trimAudio.removeAttribute('src');
  ui.trimAudio.load(); // lets go of the file
  trim = null;
  dragging = null;
}

async function loadLevels(current: Trim): Promise<void> {
  current.fetching = true;
  try {
    const answer = await api<{
      levels: number[] | null;
      duration: number | null;
    }>(`/api/files/${current.id}/levels`);
    current.levels = answer.levels;
    if (answer.duration && !current.length) setLength(current, answer.duration);
  } catch {
    current.levels = [];
  } finally {
    current.fetching = false;
  }
  if (trim === current) render();
}

/** The length, once known: the end handle starts at the end. */
function setLength(current: Trim, seconds: number): void {
  const wasWhole = current.end >= current.length;
  current.length = seconds;
  current.end = wasWhole ? seconds : Math.min(current.end, seconds);
}

function percent(seconds: number): string {
  return trim?.length ? `${(100 * seconds) / trim.length}%` : '0%';
}

function render(): void {
  const current = trim;
  if (!current) return;
  const { length, start, end } = current;
  ui.trimLoading.hidden = !!current.levels?.length;
  ui.trimLoading.textContent =
    current.levels === null
      ? 'Reading the recording…'
      : 'This recording can’t be drawn, but you can still choose the part by time.';
  drawBars(current);
  ui.trimStartHandle.style.left = percent(start);
  ui.trimEndHandle.style.left = percent(end);
  ui.trimShadeBefore.style.width = percent(start);
  ui.trimShadeAfter.style.left = percent(end);
  for (const [handle, value, low, high] of [
    [ui.trimStartHandle, start, 0, end - MIN_PART_S],
    [ui.trimEndHandle, end, start + MIN_PART_S, length],
  ] as const) {
    handle.setAttribute('aria-valuemin', String(Math.round(low)));
    handle.setAttribute('aria-valuemax', String(Math.round(high)));
    handle.setAttribute('aria-valuenow', String(Math.round(value)));
    handle.setAttribute('aria-valuetext', offset(value));
  }
  if (document.activeElement !== ui.trimFrom) ui.trimFrom.value = offset(start);
  if (document.activeElement !== ui.trimTo) ui.trimTo.value = offset(end);
  ui.trimTotal.textContent = length ? offset(length) : '';
  const part = end - start;
  const whole = start < 0.5 && end > length - 0.5;
  let summary = !length
    ? ''
    : whole
      ? `The whole recording, ${duration(length)}.`
      : `${duration(part)} of the ${duration(length)} recording.`;
  if (length && store.engine?.device === 'cuda') {
    const takes = part / 70; // about how fast it goes on a graphics card
    summary +=
      takes < 60
        ? ' Takes under a minute.'
        : ` Takes about ${duration(takes)}.`;
  }
  ui.trimSummary.textContent = summary;
  ui.trimStart.disabled = !length || part < MIN_PART_S;
  for (const button of [ui.trimPlay, ui.trimFromHere, ui.trimToHere])
    button.disabled = !current.playable;
  renderPlayer();
}

/** The loudness, as bars across the width; redrawn only when it changes. */
function drawBars(current: Trim): void {
  const levels = current.levels ?? [];
  const width = ui.trimTrack.clientWidth;
  const key = `${current.id} ${levels.length} ${width}`;
  if (key === drawn) return;
  drawn = key;
  const path = ui.trimBars.querySelector('path')!;
  const count = Math.min(levels.length, Math.floor(width / BAR_PX));
  if (!count) {
    path.setAttribute('d', '');
    return;
  }
  let d = '';
  for (let i = 0; i < count; i++) {
    const from = Math.floor((i * levels.length) / count);
    const to = Math.max(
      from + 1,
      Math.floor(((i + 1) * levels.length) / count),
    );
    let level = 0;
    for (let j = from; j < to; j++) level = Math.max(level, levels[j] ?? 0);
    const height = Math.max(2, level * 100);
    d += `M${i * BAR_PX} ${((100 - height) / 2).toFixed(1)}h${BAR_PX - 1}v${height.toFixed(1)}h${1 - BAR_PX}z`;
  }
  ui.trimBars.setAttribute('viewBox', `0 0 ${count * BAR_PX} 100`);
  path.setAttribute('d', d);
}

function renderPlayer(): void {
  const current = trim;
  if (!current) return;
  const audio = ui.trimAudio;
  const playing = !audio.paused;
  ui.trimPlay.innerHTML = `${icon(playing ? 'pause' : 'play', 'icon', 14)}<span>${playing ? 'Pause' : 'Play'}</span>`;
  ui.trimPlay.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  ui.trimNow.textContent = current.playable
    ? `${offset(audio.currentTime)}${current.length ? ` / ${offset(current.length)}` : ''}`
    : 'Can’t be played here';
  ui.trimPlayhead.style.left = percent(audio.currentTime);
  ui.trimPlayhead.hidden = !current.length || !current.playable;
}

function follow(): void {
  renderPlayer();
  if (!ui.trimAudio.paused) requestAnimationFrame(follow);
}

function seek(seconds: number): void {
  if (!trim?.playable) return;
  ui.trimAudio.currentTime = seconds;
  renderPlayer();
}

function setStart(seconds: number): void {
  if (!trim) return;
  trim.start = Math.round(clamp(seconds, 0, trim.end - MIN_PART_S));
  render();
}

function setEnd(seconds: number): void {
  if (!trim) return;
  trim.end = Math.round(clamp(seconds, trim.start + MIN_PART_S, trim.length));
  if (trim.length - trim.end < 1) trim.end = trim.length; // the very end, not a second short
  render();
}

function timeAt(clientX: number): number {
  const box = ui.trimTrack.getBoundingClientRect();
  return clamp((clientX - box.left) / box.width, 0, 1) * (trim?.length ?? 0);
}

/** Which handle a press at ``clientX`` picks up, if any. */
function handleAt(clientX: number): 'start' | 'end' | null {
  if (!trim?.length) return null;
  const box = ui.trimTrack.getBoundingClientRect();
  const x = clientX - box.left;
  const startX = (trim.start / trim.length) * box.width;
  const endX = (trim.end / trim.length) * box.width;
  const nearStart = Math.abs(x - startX) <= GRAB_PX;
  const nearEnd = Math.abs(x - endX) <= GRAB_PX;
  if (nearStart && nearEnd) return x < (startX + endX) / 2 ? 'start' : 'end';
  return nearStart ? 'start' : nearEnd ? 'end' : null;
}

async function startTranscribing(): Promise<void> {
  const current = trim;
  if (!current) return;
  const end = current.end >= current.length - 0.5 ? null : current.end;
  const session = await api<Session>(`/api/files/${current.id}/start`, {
    start: current.start,
    end,
  });
  if (store.shown?.id === current.id) store.shown.source = session.source;
  const job = jobFor(current.id);
  if (job) job.state = 'queued'; // until the next update says how it's going
  renderAll();
}

function initWave(): void {
  const wave = ui.trimWave;
  wave.addEventListener('pointerdown', (event) => {
    if (!trim?.length || event.button !== 0) return;
    event.preventDefault();
    dragging = handleAt(event.clientX);
    if (!dragging) {
      seek(timeAt(event.clientX)); // listen from here
      return;
    }
    wave.setPointerCapture(event.pointerId);
    wave.classList.add('dragging');
  });
  wave.addEventListener('pointermove', (event) => {
    if (!dragging) {
      wave.style.cursor = handleAt(event.clientX) ? 'ew-resize' : '';
      return;
    }
    if (dragging === 'start') setStart(timeAt(event.clientX));
    else setEnd(timeAt(event.clientX));
  });
  const drop = () => {
    if (!dragging || !trim) return;
    // Play from the new start, or just before the new end, to hear the place.
    seek(
      dragging === 'start' ? trim.start : Math.max(trim.start, trim.end - 3),
    );
    dragging = null;
    wave.classList.remove('dragging');
  };
  wave.addEventListener('pointerup', drop);
  wave.addEventListener('pointercancel', drop);
  new ResizeObserver(() => {
    drawn = '';
    render();
  }).observe(wave);

  // The handles move with the keyboard too: arrows a second at a time,
  // ten with Shift, a minute with Page Up and Down.
  for (const [handle, set] of [
    [ui.trimStartHandle, setStart],
    [ui.trimEndHandle, setEnd],
  ] as const) {
    handle.addEventListener('keydown', (event) => {
      if (!trim) return;
      const now = handle === ui.trimStartHandle ? trim.start : trim.end;
      const step = event.shiftKey ? 10 : 1;
      const moves: Record<string, number> = {
        ArrowLeft: now - step,
        ArrowDown: now - step,
        ArrowRight: now + step,
        ArrowUp: now + step,
        PageDown: now - 60,
        PageUp: now + 60,
        Home: 0,
        End: trim.length,
      };
      const to = moves[event.key];
      if (to === undefined) return;
      event.preventDefault();
      set(to);
    });
  }
}

function initPlayer(): void {
  const audio = ui.trimAudio;
  ui.trimPlay.addEventListener('click', () => {
    if (!trim) return;
    if (!audio.paused) return audio.pause();
    // From the playhead if it's in the chosen part, otherwise from its start.
    if (audio.currentTime < trim.start || audio.currentTime >= trim.end)
      audio.currentTime = trim.start;
    void audio.play().catch(() => undefined);
  });
  audio.addEventListener('play', follow);
  audio.addEventListener('pause', renderPlayer);
  audio.addEventListener('seeked', renderPlayer);
  audio.addEventListener('loadedmetadata', () => {
    if (!trim) return;
    if (!trim.length && Number.isFinite(audio.duration))
      setLength(trim, audio.duration);
    if (trim.start) audio.currentTime = trim.start;
    render();
  });
  audio.addEventListener('error', () => {
    if (!trim || !audio.getAttribute('src')) return;
    trim.playable = false; // a format the browser can't play; times still work
    render();
  });
  ui.trimFromHere.addEventListener('click', () => setStart(audio.currentTime));
  ui.trimToHere.addEventListener('click', () => setEnd(audio.currentTime));
}

function initFields(): void {
  for (const [field, set] of [
    [ui.trimFrom, setStart],
    [ui.trimTo, setEnd],
  ] as const) {
    field.addEventListener('change', () => {
      const seconds = parseTime(field.value);
      if (seconds !== null) set(seconds);
      field.blur();
      render(); // shows the time as it was taken, or puts back the last one
    });
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') field.blur();
    });
  }
}

export function initTrim(): void {
  initWave();
  initPlayer();
  initFields();
  ui.trimStart.addEventListener(
    'click',
    () => void act(ui.trimStart, startTranscribing),
  );
}

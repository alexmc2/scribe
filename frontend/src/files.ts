// Recordings you already have: add them with "Transcribe a file" or by
// dropping them on the window, and they're transcribed on this computer, one
// at a time. While that happens they're listed at the top of the sidebar with
// how far along they are; each then becomes a transcript like any meeting.

import { api, errorMessage, sendFile } from './api.js';
import { dropBookFiles } from './audiobooks.js';
import { child, ui } from './dom.js';
import { duration, offset } from './format.js';
import { icon } from './icons.js';
import { closeSidebar, showTranscript } from './layout.js';
import { forgetMeeting, openMeeting } from './meetings.js';
import { renderAll } from './render.js';
import { jobFor, store } from './state.js';
import { toast } from './toast.js';
import { renderTranscript } from './transcript.js';
import type { FileJob, Session } from './types.js';

/** How far along a file is, 0 to 100, or null when its length isn't known. */
export function percentDone(job: FileJob): number | null {
  if (!job.duration) return null;
  return Math.min(99, Math.floor((100 * job.done) / job.duration));
}

function timeLeft(seconds: number | null): string {
  if (seconds === null) return '';
  return seconds < 60
    ? 'less than a minute left'
    : `about ${duration(seconds)} left`;
}

/** A short status for the sidebar: "42%, about 3 min left". */
export function jobStatus(job: FileJob): string {
  switch (job.state) {
    case 'ready':
      return 'Ready to transcribe';
    case 'queued':
      return 'Waiting its turn';
    case 'waiting':
      return 'Waiting for the recording to stop';
    case 'failed':
      return job.error;
    case 'transcribing': {
      const percent = percentDone(job);
      const left = timeLeft(job.seconds_left);
      if (percent === null) return `${offset(job.done)} done`;
      return left ? `${percent}%, ${left}` : `${percent}%`;
    }
  }
}

/** The same as a sentence, for the line under the title. */
export function jobSentence(job: FileJob): string {
  switch (job.state) {
    case 'ready':
      return 'Not transcribed yet.';
    case 'queued':
      return 'Waiting for the file before it to be transcribed.';
    case 'waiting':
      return 'Waiting for the recording to stop: without a graphics card, Scribe does one at a time.';
    case 'failed':
      return `Couldn’t finish: ${job.error}`;
    case 'transcribing': {
      const left = timeLeft(job.seconds_left);
      const percent = percentDone(job);
      const progress =
        percent === null ? `${offset(job.done)} so far` : `${percent}%`;
      return `Transcribing: ${progress}${left ? `, ${left}` : ''}.`;
    }
  }
}

// Sending files ---------------------------------------------------------------

async function addFiles(files: File[]): Promise<void> {
  if (!files.length) return;
  store.adding.push(...files.map((file) => file.name));
  renderJobs();
  let opened = false;
  for (const file of files) {
    try {
      const session = await sendFile<Session>('/api/files', file);
      // Show the first one as its text comes in; the rest wait in the list.
      if (!opened) {
        opened = true;
        store.shown = session;
        closeSidebar();
        showTranscript();
        renderTranscript();
        renderAll();
      }
    } catch (error) {
      toast(`Couldn’t add “${file.name}”: ${errorMessage(error)}`, true);
    } finally {
      store.adding.splice(store.adding.indexOf(file.name), 1);
      renderJobs();
    }
  }
}

/** Stop a file (or put away one that failed). */
async function cancelJob(job: FileJob): Promise<void> {
  try {
    const { result } = await api<{ result: string }>(
      `/api/files/${job.id}/cancel`,
      {},
    );
    store.files = store.files.filter((j) => j.id !== job.id);
    if (result !== 'dismissed') forgetMeeting(job.id);
    renderJobs();
    if (result === 'trashed')
      toast('Stopped. What was transcribed is in the Trash.');
    else if (result === 'discarded')
      toast(
        job.state === 'ready'
          ? `Removed “${job.name}”.`
          : `Stopped “${job.name}”.`,
      );
  } catch (error) {
    toast(errorMessage(error), true);
  }
}

/** A file just finished: take its final details (length, end) for the page,
 * keeping the paragraphs as they are so the reader's place isn't lost. */
export async function refreshFinished(id: string): Promise<void> {
  try {
    const session = await api<Session>(`/api/meetings/${id}`);
    const shown = store.shown;
    if (shown?.id !== id) return;
    shown.source = session.source;
    shown.ended_at = session.ended_at;
    shown.path = session.path;
    renderAll();
  } catch {
    // It was deleted meanwhile; the deleted event deals with that.
  }
}

// The list in the sidebar -----------------------------------------------------

const rows = new Map<string, HTMLElement>();

interface Row {
  key: string;
  job: FileJob | null; // null while the file is still on its way
  name: string;
}

function makeRow(): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'meeting-item job';
  const item = document.createElement('button');
  item.type = 'button';
  item.className = 'meeting';
  const title = document.createElement('span');
  title.className = 'meeting-title';
  const meta = document.createElement('span');
  meta.className = 'meeting-meta job-status';
  const bar = document.createElement('span');
  bar.className = 'job-bar';
  bar.setAttribute('aria-hidden', 'true');
  bar.append(document.createElement('i'));
  item.append(title, meta, bar);
  item.addEventListener('click', () => {
    const id = wrapper.dataset.id;
    if (id && !item.disabled) void openMeeting(id);
  });
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'meeting-action';
  action.innerHTML = icon('close', 'icon', 16);
  action.addEventListener('click', () => {
    const job = store.files.find((j) => j.id === wrapper.dataset.id);
    if (job) void cancelJob(job);
  });
  wrapper.append(item, action);
  return wrapper;
}

function fillJobRow(wrapper: HTMLElement, entry: Row): void {
  const { job, name } = entry;
  const item = child<HTMLButtonElement>(wrapper, '.meeting');
  const label = job?.title || name.replace(/\.[^.]+$/, '') || name;
  child(item, '.meeting-title').textContent = label;
  item.title = job ? `${name}: ${jobStatus(job)}` : name;
  const status = job ? jobStatus(job) : 'Adding…';
  child(item, '.job-status').textContent = status;
  wrapper.dataset.id = job?.id ?? '';
  wrapper.dataset.state = job?.state ?? 'adding';
  item.disabled = !job || (job.state === 'failed' && !job.has_text);
  item.setAttribute(
    'aria-current',
    String(ui.book.hidden && !!job && store.shown?.id === job.id),
  );
  const percent = job && job.state === 'transcribing' ? percentDone(job) : 0;
  child(item, '.job-bar i').style.width = `${percent ?? 0}%`;
  const action = child<HTMLButtonElement>(wrapper, '.meeting-action');
  action.hidden = !job;
  const verb =
    job?.state === 'failed'
      ? 'Dismiss'
      : job?.state === 'ready'
        ? 'Remove'
        : 'Stop transcribing';
  action.title = verb;
  action.setAttribute('aria-label', `${verb} ${label}`);
}

/** Draw the list in place, so focus and hover survive the frequent updates. */
export function renderJobs(): void {
  const entries: Row[] = [
    ...store.files.map((job) => ({ key: job.id, job, name: job.name })),
    ...store.adding.map((name, i) => ({ key: `adding-${i}`, job: null, name })),
  ];
  const keep = new Set(entries.map((e) => e.key));
  for (const [key, row] of rows) {
    if (!keep.has(key)) {
      row.remove();
      rows.delete(key);
    }
  }
  if (entries.length && !ui.jobs.querySelector('.day')) {
    const heading = document.createElement('h2');
    heading.className = 'day';
    heading.textContent = 'Recordings';
    ui.jobs.prepend(heading);
  }
  let previous: Element | null = ui.jobs.querySelector('.day');
  for (const entry of entries) {
    let row = rows.get(entry.key);
    if (!row) {
      row = makeRow();
      rows.set(entry.key, row);
    }
    fillJobRow(row, entry);
    // Move a row only when it's out of place: moving a focused one loses focus.
    if (previous?.nextElementSibling !== row) previous?.after(row);
    previous = row;
  }
  ui.jobs.hidden = !entries.length;
}

/** The thin bar under the title of a file's transcript while it's being worked on. */
export function renderDocProgress(): void {
  const job = jobFor(store.shown?.id);
  const percent = job && job.state === 'transcribing' ? percentDone(job) : null;
  ui.docProgress.hidden =
    !job || job.state === 'failed' || job.state === 'ready';
  ui.docProgress.classList.toggle('waiting', !!job && percent === null);
  ui.docProgressFill.style.width = `${percent ?? 0}%`;
  if (percent === null) ui.docProgress.removeAttribute('aria-valuenow');
  else ui.docProgress.setAttribute('aria-valuenow', String(percent));
}

// Dropping files on the window ----------------------------------------------------

function carriesFiles(event: DragEvent): boolean {
  return !!event.dataTransfer?.types.includes('Files');
}

function initDropping(): void {
  // dragenter/dragleave fire for every element crossed, so count them.
  let depth = 0;
  const hide = () => {
    depth = 0;
    ui.dropzone.hidden = true;
  };
  window.addEventListener('dragenter', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    depth += 1;
    ui.dropzone.hidden = false;
  });
  window.addEventListener('dragover', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault(); // allows the drop
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('dragleave', (event) => {
    if (!carriesFiles(event)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) hide();
  });
  window.addEventListener('drop', (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault(); // or the browser opens the file itself
    hide();
    const files = [...(event.dataTransfer?.files ?? [])];
    if (!dropBookFiles(files)) void addFiles(files);
  });
  window.addEventListener('blur', hide);
}

export function initFiles(): void {
  for (const button of [ui.addFileButton, ui.emptyFileButton]) {
    button.addEventListener('click', () => ui.fileInput.click());
  }
  ui.fileInput.addEventListener('change', () => {
    const files = [...(ui.fileInput.files ?? [])];
    ui.fileInput.value = ''; // so choosing the same file again still counts
    void addFiles(files);
  });
  initDropping();
}

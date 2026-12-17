// Recordings you already have: add them with "Transcribe a file" or by
// dropping them on the window, and they're transcribed on this computer, one
// at a time. The Audios section shows their progress and, once complete,
// their transcripts.

import { api, errorMessage, sendFile } from './api.js';
import { dropBookFiles } from './audiobooks.js';
import { ui } from './dom.js';
import { duration, offset } from './format.js';
import { closeSidebar, showTranscript } from './layout.js';
import { forgetMeeting, renderMeetings } from './meetings.js';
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
  renderMeetings();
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
      renderMeetings();
    }
  }
}

/** Stop a file (or put away one that failed). */
export async function cancelJob(job: FileJob): Promise<void> {
  try {
    const { result } = await api<{ result: string }>(
      `/api/files/${job.id}/cancel`,
      {},
    );
    store.files = store.files.filter((j) => j.id !== job.id);
    if (result !== 'dismissed') forgetMeeting(job.id);
    renderMeetings();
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

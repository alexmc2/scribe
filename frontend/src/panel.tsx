// The details panel: names and terms, tidying up speech, the transcript file
// (export, download, archive, delete) and which model is running.

import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Checkbox } from './components/ui/checkbox.js';
import { api } from './api.js';
import { copyTranscript } from './copying.js';
import { renderDraft } from './drafts.js';
import { ui } from './dom.js';
import { homePath } from './format.js';
import { renderPickers, setLevels } from './inputs.js';
import { archiveMeeting, forgetMeeting } from './meetings.js';
import { renderAll } from './render.js';
import { jobFor, recordingOrPaused, shownKind, store } from './state.js';
import { act, toast } from './toast.js';
import type { Kind, Session } from './types.js';

const tidySetting = createRoot(ui.tidySetting);
function TidySetting({ checked }: { checked: boolean }) {
  const [pending, setPending] = useState<boolean | null>(null);
  function change(on: boolean) {
    setPending(on);
    void act(null, async () => {
      await api('/api/tidy', { on });
      if (store.engine) store.engine.settings.tidy_speech = on ? 'on' : 'off';
      toast(
        on
          ? 'Ums and uhs will be left out.'
          : 'Speech will be kept word for word.',
      );
    }).finally(() => {
      setPending(null);
      renderSettings();
    });
  }
  return (
    <label className="check">
      <Checkbox
        id="tidyToggle"
        checked={pending ?? checked}
        disabled={pending !== null}
        onCheckedChange={change}
      />
      Leave out ums and uhs
    </label>
  );
}

const KIND_HINTS: Record<Kind, string> = {
  meeting:
    'Shows when each paragraph was said and who said it. Copies and files have them too.',
  notes:
    'Just the words, with no times or names, on screen, when copied and in the file. Good for dictating.',
};

/** The Meeting / Notes switch, and the page laid out to match. */
function renderKind(): void {
  const kind = shownKind();
  ui.sheet.dataset.kind = kind;
  for (const button of ui.kindPicker.querySelectorAll<HTMLElement>(
    '[data-kind]',
  )) {
    button.setAttribute('aria-checked', String(button.dataset.kind === kind));
  }
  ui.kindHint.textContent = KIND_HINTS[kind];
  ui.title.placeholder =
    kind === 'notes' ? 'Untitled notes' : 'Untitled meeting';
}

/** Make the shown recording a meeting or notes, and new recordings the same. */
async function setKind(kind: Kind): Promise<void> {
  const id = store.shown?.id;
  await api('/api/kind', id ? { kind, id } : { kind });
  for (const session of new Set([store.shown, store.live])) {
    if (session && session.id === id) session.kind = kind;
  }
  if (store.engine) store.engine.settings.kind = kind;
  renderAll();
}

/** Model status, saved input choices, names and terms, and tidying. */
export function renderSettings(): void {
  const engine = store.engine;
  if (!engine) return;
  ui.engine.replaceChildren();
  if (engine.model) {
    // One span, so the flex gap after the status dot doesn't split the sentence.
    const text = document.createElement('span');
    const where = document.createElement('span');
    where.textContent =
      engine.device === 'cuda' ? 'GPU' : "CPU (slow: the GPU couldn't be used)";
    if (engine.device !== 'cuda') where.className = 'warn';
    text.append(`${engine.model} on `, where);
    ui.engine.append(text);
  }
  renderPickers();
  if (document.activeElement !== ui.vocabText) {
    ui.vocabText.value = engine.settings.vocabulary ?? '';
    ui.vocabSave.disabled = true;
  }
  tidySetting.render(
    <TidySetting checked={engine.settings.tidy_speech !== 'off'} />,
  );
  renderKind();
  ui.folderButton.title = `Open ${homePath(engine.folder ?? '')}`;
  if (!recordingOrPaused()) setLevels([]);
}

/** Where the shown meeting's file is, with export and delete. */
export function renderFile(): void {
  renderDraft();
  const session = store.shown;
  ui.fileSection.hidden = !session;
  if (!session) return;
  for (const link of ui.fileSection.querySelectorAll<HTMLAnchorElement>(
    'a[data-export]',
  )) {
    link.href = `/api/meetings/${session.id}/export.${link.dataset.export}`;
  }
  const folder = homePath(store.engine?.folder ?? '');
  const draft = session.draft;
  ui.filePath.textContent = draft
    ? `Not saved yet. Once you save it, it goes in ${folder}.`
    : session.path
      ? homePath(session.path)
      : `Saved to ${folder} once the first words are transcribed.`;
  const isRecording = session.id === store.live?.id && recordingOrPaused();
  const job = jobFor(session.id);
  const waiting = job?.state === 'ready';
  // Nothing to copy or download before it's transcribed, nor to show before it's saved.
  for (const item of ui.fileSection.querySelectorAll<HTMLElement>(
    '[data-export]',
  )) {
    item.hidden = waiting || (draft && item.dataset.export === 'reveal');
  }
  const transcribing = !!job && job.state !== 'failed' && !waiting;
  ui.archiveButton.textContent = session.archived
    ? 'Unarchive meeting'
    : 'Archive meeting';
  ui.archiveButton.disabled =
    (isRecording || transcribing || waiting || draft) && !session.archived;
  ui.archiveButton.title = isRecording
    ? 'Stop recording before archiving this meeting.'
    : transcribing || waiting
      ? 'Wait until it’s transcribed before archiving it.'
      : draft
        ? 'Save it before archiving it.'
        : session.archived
          ? 'Put it back in the list of meetings.'
          : 'Keep it, but take it out of the list of meetings.';
  ui.deleteButton.disabled = isRecording;
  ui.deleteButton.title = isRecording
    ? 'Stop recording before deleting this meeting.'
    : '';
  ui.deleteButton.textContent = waiting
    ? 'Remove recording'
    : transcribing
      ? 'Stop and delete'
      : draft
        ? 'Delete transcript'
        : 'Delete meeting';
  ui.deleteQuestion.textContent = waiting
    ? 'Remove this recording from Scribe? It hasn’t been transcribed.'
    : transcribing
      ? 'Stop transcribing, and move what’s done so far to the Trash?'
      : draft
        ? 'Move this unsaved transcript to the Trash?'
        : 'Move this meeting and its transcript file to the Trash?';
  ui.deleteYes.textContent = waiting
    ? 'Remove'
    : transcribing
      ? 'Stop and delete'
      : 'Move to Trash';
  if (isRecording) hideDeleteConfirm();
}

/** Fetch the export ourselves (rather than following a link) so we know when it's done. */
async function download(session: Session, kind: 'txt' | 'md'): Promise<void> {
  const response = await fetch(`/api/meetings/${session.id}/export.${kind}`);
  if (!response.ok)
    throw new Error(
      `Couldn't download the transcript (error ${response.status}).`,
    );
  const blob = await response.blob();
  const match = /filename\*=UTF-8''([^;]+)/i.exec(
    response.headers.get('Content-Disposition') ?? '',
  );
  const name = match?.[1] ? decodeURIComponent(match[1]) : `transcript.${kind}`;
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  toast(`Downloaded “${name}”`);
}

// Deleting asks once more in place, rather than in a browser dialog.
function hideDeleteConfirm(): void {
  ui.deleteConfirm.hidden = true;
  ui.deleteButton.hidden = false;
}

export function initPanel(): void {
  ui.fileSection.addEventListener('click', (event) => {
    const item = (event.target as Element).closest<HTMLElement>(
      '[data-export]',
    );
    const session = store.shown;
    if (!item || !session) return;
    const kind = item.dataset.export;
    if (kind === 'copy') {
      event.preventDefault();
      void copyTranscript();
    } else if (kind === 'reveal') {
      event.preventDefault();
      void act(null, () => api(`/api/meetings/${session.id}/reveal`, {}));
    } else if (kind === 'txt' || kind === 'md') {
      event.preventDefault();
      void act(item, () => download(session, kind));
    }
  });

  ui.folderButton.addEventListener(
    'click',
    () => void act(null, () => api('/api/folder/open', {})),
  );

  ui.archiveButton.addEventListener('click', () => {
    const session = store.shown;
    if (session)
      void act(ui.archiveButton, () =>
        archiveMeeting(session.id, !session.archived),
      );
  });

  ui.deleteButton.addEventListener('click', () => {
    ui.deleteButton.hidden = true;
    ui.deleteConfirm.hidden = false;
    ui.deleteCancel.focus();
  });
  ui.deleteCancel.addEventListener('click', () => {
    hideDeleteConfirm();
    ui.deleteButton.focus();
  });
  ui.deleteYes.addEventListener(
    'click',
    () =>
      void act(ui.deleteYes, async () => {
        const session = store.shown;
        if (!session) return;
        const answer = await api<{ result?: string }>(
          `/api/meetings/${session.id}/delete`,
          {},
        );
        hideDeleteConfirm();
        forgetMeeting(session.id);
        toast(
          answer.result !== 'discarded'
            ? 'Moved to the Trash.'
            : session.source?.chosen === false
              ? `Removed “${session.source.name}”.`
              : 'Stopped. Nothing had been transcribed yet.',
        );
      }),
  );

  ui.kindPicker.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLElement>(
      '[data-kind]',
    );
    const kind = button?.dataset.kind as Kind | undefined;
    if (kind && kind !== shownKind()) void act(null, () => setKind(kind));
  });

  ui.vocabText.addEventListener('input', () => {
    ui.vocabSave.disabled =
      ui.vocabText.value.trim() === (store.engine?.settings.vocabulary ?? '');
  });
  ui.vocabForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void act(null, async () => {
      await api('/api/vocabulary', { text: ui.vocabText.value });
      if (store.engine)
        store.engine.settings.vocabulary = ui.vocabText.value.trim();
      ui.vocabSave.disabled = true;
      toast('Names and terms saved.');
    });
  });
}

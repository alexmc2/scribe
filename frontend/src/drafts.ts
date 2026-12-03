// A recording file's transcript starts as a draft: kept in Scribe, but not in
// the transcripts folder until it's been checked over. Cut what isn't wanted
// (the chat before a lesson starts, say), correct words, then save it.

import { api } from './api.js';
import { ui } from './dom.js';
import { editsSaved } from './editing.js';
import { loadMeetings } from './meetings.js';
import { renderAll } from './render.js';
import { jobFor, store } from './state.js';
import { act, toast } from './toast.js';
import { renderTranscript } from './transcript.js';
import type { Block, Session } from './types.js';

/** Whether the shown transcript is a draft that's finished, so it can be cut and saved. */
export function draftReady(session: Session | null = store.shown): boolean {
  if (!session?.draft) return false;
  const job = jobFor(session.id);
  return !job || job.state === 'failed'; // a failed file keeps what it got through
}

/** The note above a finished draft, and the cutting tools beside its paragraphs. */
export function renderDraft(): void {
  const ready = draftReady();
  ui.sheet.dataset.draft = String(ready);
  ui.draftBar.hidden = !ready;
  ui.saveDraftButton.disabled = !store.shown?.blocks.some((b) => b.text);
}

function rowTop(id: number | null): number | null {
  const row = ui.rows.querySelector(`.row[data-id="${id}"]`);
  return row ? row.getBoundingClientRect().top : null;
}

/** Redraw the paragraphs from a new copy of the draft, keeping the paragraph
 * at ``anchor`` where it was on screen so the reader doesn't lose their place. */
function showChanged(session: Session, anchor: number | null): void {
  if (store.shown?.id !== session.id) return;
  const before = rowTop(anchor);
  store.shown = session;
  renderTranscript();
  renderAll();
  const after = rowTop(anchor);
  if (before !== null && after !== null)
    ui.scroller.scrollTop += after - before;
  void loadMeetings();
}

async function putBack(
  id: string,
  blocks: Block[],
  anchor: number,
): Promise<void> {
  const session = await api<Session>(`/api/meetings/${id}/put-back`, {
    blocks,
  });
  showChanged(session, anchor);
  toast('Put back.');
}

type Cut = 'cut-before' | 'cut' | 'cut-after';

async function cut(tool: Cut, id: number): Promise<void> {
  await editsSaved(); // a paragraph being corrected is saved first
  const session = store.shown;
  const blocks = session?.blocks ?? [];
  const at = blocks.findIndex((b) => b.id === id);
  if (!session || at < 0) return;
  const chosen =
    tool === 'cut-before'
      ? blocks.slice(0, at)
      : tool === 'cut-after'
        ? blocks.slice(at + 1)
        : [blocks[at]!];
  const count = chosen.filter((b) => b.text).length;
  if (!chosen.length) return;
  // Keep in view what stays: this paragraph, or for a single cut the one after it.
  const anchor =
    tool === 'cut' ? ((blocks[at + 1] ?? blocks[at - 1])?.id ?? null) : id;
  const answer = await api<{ session: Session; cut: Block[] }>(
    `/api/meetings/${session.id}/cut`,
    { blocks: chosen.map((b) => b.id) },
  );
  showChanged(answer.session, anchor);
  const paragraphs =
    count === 1 ? 'the paragraph' : `${count.toLocaleString()} paragraphs`;
  toast(
    tool === 'cut'
      ? 'Cut the paragraph.'
      : `Cut ${paragraphs} ${tool === 'cut-before' ? 'before' : 'after'} it.`,
    false,
    {
      label: 'Undo',
      run: () =>
        void act(null, () => putBack(session.id, answer.cut, anchor ?? id)),
    },
  );
}

async function saveDraft(): Promise<void> {
  await editsSaved();
  const session = store.shown;
  if (!session) return;
  const saved = await api<Session>(`/api/meetings/${session.id}/save`, {});
  if (store.shown?.id === session.id) {
    store.shown.draft = false;
    store.shown.txt_name = saved.txt_name;
    store.shown.path = saved.path;
  }
  renderAll();
  void loadMeetings();
  toast('Saved to your transcripts folder.', false, {
    label: 'Show in folder',
    run: () =>
      void act(null, () => api(`/api/meetings/${session.id}/reveal`, {})),
  });
}

export function initDrafts(): void {
  ui.rows.addEventListener('click', (event) => {
    const button = (event.target as Element).closest<HTMLElement>(
      '[data-tool^="cut"]',
    );
    const row = button?.closest<HTMLElement>('.row');
    if (!button || !row || !draftReady()) return;
    const tool = button.dataset.tool as Cut;
    void act(button, () => cut(tool, Number(row.dataset.id)));
  });
  ui.saveDraftButton.addEventListener(
    'click',
    () => void act(ui.saveDraftButton, saveDraft),
  );
}

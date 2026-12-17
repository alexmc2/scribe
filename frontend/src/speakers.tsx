// Naming who spoke. Clicking a paragraph's speaker tag (or "Add who said
// this") swaps in a small text box; Enter or clicking away saves, Escape
// cancels. Renaming a voice such as "Others" then offers to rename it
// everywhere in the meeting, which also names the speech still to come.

import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from './components/ui/combobox.js';
import { api, errorMessage } from './api.js';
import { child, ui } from './dom.js';
import { tidy } from './format.js';
import { blockById, store, upsert } from './state.js';
import { toast } from './toast.js';
import { fillSpeaker, showBlock } from './transcript.js';
import type { Block } from './types.js';

interface Naming {
  id: number; // block id
  sessionId: string;
  before: string; // the name when naming began; '' for none
  row: HTMLElement;
  input: HTMLInputElement;
  root: Root;
}

let naming: Naming | null = null;

/** Names already used in the shown meeting, offered as suggestions. */
function suggestions(): string[] {
  const names = new Set<string>();
  for (const block of store.shown?.blocks ?? []) {
    if (block.speaker && block.text) names.add(block.speaker);
  }
  names.add('You');
  return [...names];
}

function SpeakerInput({ name }: { name: string }) {
  return (
    <Combobox<string>
      items={suggestions()}
      filter={(item, query) =>
        query === name ||
        item.toLocaleLowerCase().includes(query.toLocaleLowerCase())
      }
      defaultInputValue={name}
      defaultOpen
      onValueChange={(next) => {
        if (next && naming) {
          naming.input.value = next;
          void commitNaming();
        }
      }}
    >
      <ComboboxInput
        className="speaker-input"
        placeholder="Name"
        maxLength={60}
        autoComplete="off"
        spellCheck={false}
        aria-label="Who said this"
        onBlur={() => void commitNaming()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            cancelNaming();
          } else if (
            event.key === 'Enter' &&
            !event.currentTarget.hasAttribute('aria-activedescendant')
          ) {
            event.preventDefault();
            void commitNaming();
          }
        }}
      />
      <ComboboxContent>
        <ComboboxList>
          {(name: string) => (
            <ComboboxItem key={name} value={name}>
              {name}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}

function startNaming(row: HTMLElement): void {
  const session = store.shown;
  const block = blockById(Number(row.dataset.id));
  if (!session || !block) return;
  if (naming) void commitNaming();
  const host = document.createElement('span');
  row.classList.add('naming');
  child(row, '.speaker').after(host);
  const root = createRoot(host);
  flushSync(() => root.render(<SpeakerInput name={block.speaker ?? ''} />));
  const input = child<HTMLInputElement>(host, '.speaker-input');
  naming = {
    id: block.id,
    sessionId: session.id,
    before: block.speaker ?? '',
    row,
    input,
    root,
  };
  input.focus();
  input.select();
}

/** Put the speaker tag back in place of the text box. */
function stopNaming(): Naming | null {
  const current = naming;
  if (!current) return null;
  naming = null;
  current.row.classList.remove('naming');
  const hadFocus = document.activeElement === current.input;
  const host = current.input.parentElement;
  current.root.unmount();
  host?.remove();
  if (hadFocus && current.row.isConnected) {
    // Keep keyboard users where they were, rather than at the top of the page.
    const speaker = child<HTMLButtonElement>(current.row, '.speaker');
    (speaker.hidden
      ? child<HTMLButtonElement>(current.row, '[data-tool="name"]')
      : speaker
    ).focus({ preventScroll: true });
  }
  return current;
}

export function cancelNaming(): void {
  stopNaming();
}

/** Take in changed paragraphs from the server and show them. */
function apply(sessionId: string, blocks: Block[]): void {
  for (const block of blocks) {
    for (const session of new Set([store.shown, store.live])) {
      if (session?.id === sessionId) upsert(session, block);
    }
    if (store.shown?.id === sessionId) showBlock(block);
  }
}

async function commitNaming(): Promise<void> {
  const current = stopNaming();
  if (!current) return;
  const name = tidy(current.input.value);
  const { id, sessionId, before, row } = current;
  if (name === before) return;
  fillSpeaker(row, name || null); // show it straight away
  let block: Block;
  try {
    block = await api<Block>(
      `/api/meetings/${sessionId}/blocks/${id}/speaker`,
      {
        name,
      },
    );
  } catch (error) {
    toast(`Couldn't change who said this: ${errorMessage(error)}`, true);
    if (row.isConnected) fillSpeaker(row, before || null);
    return;
  }
  apply(sessionId, [block]);
  offerRenameAll(sessionId, before, name);
}

/** After naming one paragraph, offer to rename the rest by the same speaker. */
function offerRenameAll(sessionId: string, before: string, name: string): void {
  const session = store.shown?.id === sessionId ? store.shown : null;
  if (!session || !before || !name) return;
  const rest = session.blocks.filter(
    (b) => b.speaker === before && b.text,
  ).length;
  if (!rest) return;
  const paragraphs = rest === 1 ? 'paragraph says' : 'paragraphs say';
  toast(
    `Changed to “${name}”. ${rest} more ${paragraphs} “${before}”.`,
    false,
    {
      label: 'Change all',
      run: () => void renameAll(sessionId, before, name),
    },
  );
}

async function renameAll(
  sessionId: string,
  before: string,
  name: string,
): Promise<void> {
  try {
    const { blocks } = await api<{ blocks: Block[] }>(
      `/api/meetings/${sessionId}/speakers`,
      { from: before, to: name },
    );
    apply(sessionId, blocks);
    toast(`Everything said by “${before}” is now “${name}”.`);
  } catch (error) {
    toast(`Couldn't rename “${before}”: ${errorMessage(error)}`, true);
  }
}

export function initSpeakers(): void {
  ui.rows.addEventListener('click', (event) => {
    const target = event.target as Element;
    const button = target.closest('.speaker, [data-tool="name"]');
    const row = button?.closest<HTMLElement>('.row');
    if (row) startNaming(row);
  });
}

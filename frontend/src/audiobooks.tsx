// Keep the editor mounted when switching between the transcript and audiobook.
// Only progress and generated audio survive a reload of this local app.
import { createRoot } from 'react-dom/client';
import { CircleHelp } from 'lucide-react';
import { api, errorMessage, sendFile } from './api.js';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from './components/ui/alert-dialog.js';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from './components/ui/popover.js';
import { Progress } from './components/ui/progress.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './components/ui/select.js';
import { Slider } from './components/ui/slider.js';
import { byId, ui } from './dom.js';
import { renderStatus } from './header.js';
import { icon } from './icons.js';
import { closeDrawers } from './layout.js';
import { renderMeetings } from './meetings.js';
import { Player, ReadingPlayer } from './playback.js';
import { store } from './state.js';
import { toast } from './toast.js';
import type { Audiobooks } from './types.js';

interface Options extends Audiobooks {
  languages: Record<string, string>;
  controls: Record<string, [string, number, number, number]>;
  setup: string;
}

const path = '/api/audiobooks';
const settingsRoot = createRoot(byId('bookSettings'));
const fields = byId<HTMLFieldSetElement>('bookFields');
const title = byId<HTMLInputElement>('bookTitle');
const text = byId<HTMLTextAreaElement>('bookText');
const file = byId<HTMLInputElement>('bookFile');
const sample = byId<HTMLInputElement>('bookSample');
const listen = createRoot(byId('bookListen'));
const preview = byId<HTMLButtonElement>('bookPreview');
const read = byId<HTMLButtonElement>('bookRead');
const cancel = byId<HTMLButtonElement>('bookCancel');
const activity = createRoot(byId('bookActivity'));
const status = byId('bookStatus');
const outputs = byId('bookOutputs');
const problem = byId('bookProblem');
const players = createRoot(outputs);
const guidance: Record<string, string> = {
  exaggeration:
    'Higher values add emphasis and emotion. Start at 0.50 for a neutral reading.',
  cfg_weight:
    'Lower values can slow a fast speaker. Raise this to follow the voice more closely.',
  temperature:
    'Lower values give a steadier delivery. Higher values add variation.',
  repetition_penalty:
    'Raise this a little if the narrator gets stuck repeating a sound.',
  min_p: 'Raise Min P to rule out less likely sounds and reduce variation.',
  top_p: 'Lower Top P to narrow the range of sounds the model can choose.',
};

let voice: File | null = null;
let pending = '';
let options: Options | null = null;
let language = 'en';
let model = 'v3';
let settings: Record<string, number> = {};
let voiceUrl = '';
let error = '';

// Typing into a long chapter shouldn't rebuild the voice controls.
function updateDraft(): void {
  const empty = !(
    voice ||
    title.value ||
    text.value ||
    store.books.outputs.length ||
    store.books.error
  );
  if (!store.books.active) {
    activity.render(
      !ui.book.hidden && <ClearBook disabled={!!pending || empty} />,
    );
  }
  preview.disabled = read.disabled =
    fields.disabled || !options || !!options.setup || !text.value.trim();
  byId('bookCount').textContent = text.value
    ? `${[...text.value].length.toLocaleString()} characters`
    : '';
}

function update(): void {
  const job = store.books.active;
  fields.disabled = !!job || !!pending;
  preview.hidden = read.hidden = !!job;
  cancel.hidden = !job;
  updateDraft();
  renderVoice();
  cancel.disabled = !!pending;
  problem.textContent = error || options?.setup || store.books.error;
  problem.hidden = !problem.textContent;
  if (job) {
    const { done, total } = job;
    activity.render(
      <Progress
        id="bookProgress"
        aria-label="Reading progress"
        value={done < 0 || job.preview ? null : done}
        max={total}
      />,
    );
    status.textContent =
      pending ||
      (done < 0
        ? 'Loading Chatterbox…'
        : done === total
          ? 'Finishing audio…'
          : job.preview
            ? 'Reading the opening…'
            : `Reading passage ${done + 1} of ${total}…`);
  } else {
    status.textContent =
      pending ||
      (store.books.outputs.some((r) => !r.preview)
        ? 'Download your chapter before quitting Scribe.'
        : 'Preview about 30 seconds or the whole text if shorter.');
  }
}

async function run(
  message: string,
  action: () => Promise<void>,
): Promise<void> {
  if (pending) return;
  pending = message;
  error = '';
  update();
  try {
    await action();
  } catch (reason) {
    error = errorMessage(reason);
  } finally {
    pending = '';
    update();
  }
}

export function renderBooks(next: Audiobooks): void {
  const previous = store.books;
  store.books = next;
  const finished = next.outputs.find((item) => item.id === previous.active?.id);
  if (
    previous.outputs.map((r) => r.id).join() !==
    next.outputs.map((r) => r.id).join()
  ) {
    renderMeetings();
    players.render(
      next.outputs.map((r) => (
        <ReadingPlayer
          key={r.id}
          id={r.id}
          url={path + '/' + r.id}
          title={r.title}
          preview={r.preview}
        />
      )),
    );
  }
  byId('bookLink').textContent = store.books.active
    ? 'Reading audiobook…'
    : 'Create audiobook';
  update();
  if (finished) {
    const message = finished.preview
      ? 'Preview ready.'
      : 'Audiobook ready to download.';
    if (!ui.book.hidden) {
      requestAnimationFrame(() => outputs.scrollIntoView({ block: 'nearest' }));
      status.textContent = message;
    } else {
      toast(message, false, { label: 'Listen', run: openBook });
    }
  }
}

function choice(
  id: string,
  label: string,
  items: Record<string, string>,
  value: string,
  change: (v: string) => void,
) {
  return (
    <div>
      <label id={id + 'Label'} htmlFor={id}>
        {label}
      </label>
      <Select
        items={items}
        value={value}
        disabled={fields.disabled}
        onValueChange={(v) => {
          if (v) {
            change(v);
            renderVoice();
          }
        }}
      >
        <SelectTrigger id={id} aria-labelledby={id + 'Label'}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(items).map(([key, name]) => (
            <SelectItem key={key} value={key}>
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function renderVoice(): void {
  if (!options || ui.book.hidden) {
    settingsRoot.render(null);
    return;
  }
  const controls = Object.entries(options.controls);
  settingsRoot.render(
    <>
      <div className="book-choices">
        {choice(
          'bookLanguage',
          'Language',
          options.languages,
          language,
          (v) => (language = v),
        )}
        {choice(
          'bookModel',
          'Model',
          { v3: 'v3', v2: 'v2' },
          model,
          (v) => (model = v),
        )}
      </div>
      <div className="book-row">
        <div className="book-buttons">
          <h3>Voice settings</h3>
          <Popover>
            <PopoverTrigger
              className="icon-button"
              aria-label="About voice settings"
            >
              <CircleHelp size={16} />
            </PopoverTrigger>
            <PopoverContent align="end" side="bottom" className="voice-guide">
              <PopoverTitle>Voice settings</PopoverTitle>
              <dl>
                {controls.map(([key, [name]]) => (
                  <div key={key}>
                    <dt>{name}</dt>
                    <dd>{guidance[key]}</dd>
                  </div>
                ))}
              </dl>
            </PopoverContent>
          </Popover>
        </div>
        <button
          type="button"
          className="book-reset"
          id="bookReset"
          onClick={reset}
        >
          Reset
        </button>
      </div>
      <div id="bookControls">
        {controls.map(([key, [name, min, max, initial]]) => {
          const value = settings[key] ?? initial;
          return (
            <div className="book-control" key={key}>
              <span>{name}</span>
              <Slider
                label={name}
                name={key}
                value={value}
                min={min}
                max={max}
                step={0.01}
                disabled={fields.disabled}
                onValueChange={(v) => {
                  settings[key] = v;
                  renderVoice();
                }}
              />
              <span aria-hidden="true">{value.toFixed(2)}</span>
            </div>
          );
        })}
      </div>
      <p>For a calmer reading, try lowering exaggeration and temperature.</p>
    </>,
  );
}

function reset(): void {
  settings = {};
  renderVoice();
}

async function openBook(): Promise<void> {
  closeDrawers();
  if (!ui.book.hidden) return;
  location.hash = 'audiobook';
  setPage(true);
  if (!options || options.setup) {
    await run('Checking Chatterbox…', async () => {
      options = await api<Options>(path);
      renderBooks(options);
    });
  }
}

/** A sidebar result opens the player without starting playback. */
export async function openReading(id: string): Promise<void> {
  await openBook();
  const player = document.getElementById('reading-' + id);
  player?.scrollIntoView({ block: 'nearest' });
  player
    ?.querySelector<HTMLButtonElement>('.play')
    ?.focus({ preventScroll: true });
}

function setPage(open: boolean): void {
  ui.book.hidden = !open;
  ui.scroller.hidden = ui.panel.hidden = open;
  ui.app.classList.toggle('book-view', open);
  ui.bookOpen.setAttribute('aria-current', open ? 'page' : 'false');
  renderMeetings();
  renderStatus();
  if (open) {
    ui.trimAudio.pause();
    byId('bookHeading').focus({ preventScroll: true });
    if (store.books.outputs.length)
      outputs.scrollIntoView({ block: 'nearest' });
  } else {
    ui.book.querySelectorAll('audio').forEach((audio) => audio.pause());
    ui.sidebarToggle.focus({ preventScroll: true });
  }
  update();
}

function route(): void {
  if (location.hash === '#audiobook') void openBook();
  else if (!ui.book.hidden) setPage(false);
}

function setVoice(next: File | null): void {
  if (next && next.size > 16 * 1024 * 1024)
    throw new Error('Choose a voice sample up to 16 MB.');
  voice = next;
  if (voiceUrl) URL.revokeObjectURL(voiceUrl);
  voiceUrl = voice ? URL.createObjectURL(voice) : '';
  listen.render(
    voiceUrl && <Player key={voiceUrl} src={voiceUrl} label="Voice sample" />,
  );
  byId('bookFilename').textContent = voice?.name ?? '';
  byId('bookReference').hidden = !voice;
  byId('bookDefault').hidden = !!voice;
  update();
}

const isDocument = (item: File) =>
  /\.(txt|md|markdown|docx|pdf)$/i.test(item.name);

async function addFiles(
  files: File[],
  source?: HTMLInputElement,
): Promise<void> {
  if (ui.book.hidden) await openBook();
  if (store.books.active || pending) {
    error = 'Wait for this reading to finish before dropping files.';
    update();
    return;
  }
  await run('Opening files…', async () => {
    const docs = source === file ? files : files.filter(isDocument);
    const samples = files.filter((item) => !docs.includes(item));
    if (docs.length > 1 || samples.length > 1)
      throw new Error('Choose one document and one voice sample at a time.');
    if (
      (source === sample && docs.length) ||
      samples.some(
        (item) =>
          !item.type.startsWith('audio/') &&
          !/\.(wav|mp3|m4a|flac|ogg|aac|webm|opus)$/i.test(item.name),
      )
    )
      throw new Error('Choose an audio file for the voice sample.');
    const doc = docs[0];
    if (doc) {
      if (doc.size > 10 * 1024 * 1024)
        throw new Error('Choose a document up to 10 MB.');
      const result = await sendFile<{ text: string }>(path + '/document', doc);
      text.value = result.text;
      title.value = doc.name.replace(/\.[^.]+$/, '').slice(0, 120);
    }
    if (samples[0]) setVoice(samples[0]);
  });
}

/** On the audiobook page, audio belongs to the narrator, never to Whisper. */
export function dropBookFiles(files: File[]): boolean {
  if (ui.book.hidden && !files.some(isDocument)) return false;
  void addFiles(files);
  return true;
}

function encode(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('Choose the voice file again.'));
    reader.readAsDataURL(file);
  });
}

function generate(short: boolean): void {
  void run('Preparing the reading…', async () => {
    const result = await api<Audiobooks>(path, {
      text: text.value,
      title: title.value.trim() || 'Untitled chapter',
      language,
      model,
      settings,
      preview: short,
      sample: voice ? await encode(voice) : null,
    });
    renderBooks(result);
  });
}

export function initAudiobooks(): void {
  ui.bookOpen.onclick = ui.emptyBook.onclick = openBook;
  byId('bookBack').insertAdjacentHTML('afterbegin', icon('back', 'icon', 16));
  window.addEventListener('hashchange', route);
  route();
  ui.book.addEventListener(
    'play',
    (event) => {
      for (const other of ui.book.querySelectorAll('audio'))
        if (other !== event.target) other.pause();
    },
    true,
  );
  byId('bookImport').onclick = () => file.click();
  byId('bookChoose').onclick = () => sample.click();
  for (const input of [file, sample]) {
    input.onchange = () => {
      if (input.files?.length) void addFiles([...input.files], input);
      input.value = '';
    };
  }
  byId('bookRemove').onclick = () => setVoice(null);
  text.oninput = title.oninput = updateDraft;
  preview.onclick = () => generate(true);
  read.onclick = () => generate(false);
  cancel.onclick = () =>
    void run('Cancelling…', async () => {
      if (store.books.active)
        await api(`${path}/${store.books.active.id}/cancel`, {});
    });
}

function ClearBook({ disabled }: { disabled: boolean }) {
  function clearChapter() {
    void run('Clearing…', async () => {
      await api(path + '/clear', {});
      text.value = title.value = '';
      setVoice(null);
      reset();
    });
  }
  return (
    <AlertDialog>
      <AlertDialogTrigger
        className="book-reset"
        id="bookClear"
        disabled={disabled}
      >
        Clear
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogTitle>Clear this chapter?</AlertDialogTitle>
        <AlertDialogDescription>
          This removes the text, voice sample and generated audio from Scribe.
          Files you’ve downloaded will stay on your computer.
        </AlertDialogDescription>
        <footer>
          <AlertDialogCancel className="button">Cancel</AlertDialogCancel>
          <AlertDialogAction className="button primary" onClick={clearChapter}>
            Clear chapter
          </AlertDialogAction>
        </footer>
      </AlertDialogContent>
    </AlertDialog>
  );
}

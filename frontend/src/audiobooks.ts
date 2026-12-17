// The editor stays in the page when closed. Only the generated audio and
// reading progress survive a reload, for as long as this Scribe is running.
import { api, errorMessage, sendFile } from './api.js';
import { byId, ui } from './dom.js';
import { icon } from './icons.js';
import { store } from './state.js';
import { toast } from './toast.js';
import type { Audiobooks, Reading } from './types.js';

interface Options extends Audiobooks {
  languages: Record<string, string>;
  controls: Record<string, [string, number, number, number]>;
  setup: string;
}

const path = '/api/audiobooks';
const dialog = byId<HTMLDialogElement>('book');
const fields = byId<HTMLFieldSetElement>('bookFields');
const title = byId<HTMLInputElement>('bookTitle');
const text = byId<HTMLTextAreaElement>('bookText');
const language = byId<HTMLSelectElement>('bookLanguage');
const model = byId<HTMLSelectElement>('bookModel');
const controls = byId('bookControls');
const file = byId<HTMLInputElement>('bookFile');
const sample = byId<HTMLInputElement>('bookSample');
const listen = byId<HTMLAudioElement>('bookListen');
const preview = byId<HTMLButtonElement>('bookPreview');
const read = byId<HTMLButtonElement>('bookRead');
const cancel = byId<HTMLButtonElement>('bookCancel');
const clear = byId<HTMLButtonElement>('bookClear');
const status = byId('bookStatus');
const progress = byId<HTMLProgressElement>('bookProgress');
const outputs = byId('bookOutputs');
const problem = byId('bookProblem');
const tip = byId('bookTip');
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

let books: Audiobooks = { active: null, outputs: [], error: '' };
let voice: File | null = null;
let pending = '';
let setup = '';
let error = '';

function update(): void {
  const job = books.active;
  fields.disabled = !!job || !!pending;
  clear.hidden = preview.hidden = read.hidden = !!job;
  cancel.hidden = !job;
  clear.disabled =
    !!pending ||
    !(
      voice ||
      title.value ||
      text.value ||
      books.outputs.length ||
      books.error
    );
  preview.disabled = read.disabled =
    fields.disabled || !!setup || !language.length || !text.value.trim();
  cancel.disabled = !!pending;
  problem.textContent = error || setup || books.error;
  problem.hidden = !problem.textContent;
  progress.hidden = !job;
  if (job) {
    const { done, total } = job;
    progress.max = total;
    if (done < 0) progress.removeAttribute('value');
    else progress.value = done;
    status.textContent =
      pending ||
      (done < 0
        ? 'Loading Chatterbox…'
        : done === total
          ? 'Finishing audio…'
          : `Reading passage ${done + 1} of ${total}…`);
  } else {
    status.textContent =
      pending ||
      (books.outputs.some((r) => !r.preview)
        ? 'Download your chapter before quitting Scribe.'
        : 'Preview the opening before reading the full chapter.');
  }
  byId('bookCount').textContent = text.value
    ? `${[...text.value].length.toLocaleString()} characters`
    : '';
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

function player(reading: Reading): HTMLElement {
  const row = document.createElement('section');
  row.className = 'book-player';
  const label = document.createElement('h3');
  label.textContent = reading.preview ? 'Opening preview' : reading.title;
  const audio = document.createElement('audio');
  audio.setAttribute('aria-label', label.textContent);
  audio.controls = true;
  audio.preload = 'metadata';
  const url = `${path}/${reading.id}`;
  audio.src = url + '.wav';
  row.append(label, audio);
  if (!reading.preview) {
    const downloads = document.createElement('div');
    downloads.className = 'book-buttons';
    for (const format of ['mp3', 'm4a', 'wav']) {
      const link = document.createElement('a');
      link.className = 'button small';
      link.innerHTML = icon('download', '', 15);
      link.append(format.toUpperCase());
      link.setAttribute('aria-label', 'Download ' + link.textContent);
      link.href = url + '.' + format + '?download=1';
      link.download = '';
      downloads.append(link);
    }
    row.append(downloads);
  }
  return row;
}

export function renderBooks(next: Audiobooks): void {
  const finished = next.outputs.find((item) => item.id === books.active?.id);
  if (
    books.outputs.map((r) => r.id).join() !==
    next.outputs.map((r) => r.id).join()
  ) {
    outputs.replaceChildren(...next.outputs.map(player));
  }
  books = next;
  byId('bookLink').textContent = books.active
    ? 'Reading audiobook…'
    : 'Create audiobook';
  update();
  if (finished) {
    const message = finished.preview
      ? 'Preview ready.'
      : 'Audiobook ready to download.';
    if (dialog.open) {
      outputs.scrollIntoView({ block: 'nearest' });
      status.textContent = message;
    } else {
      toast(message, false, { label: 'Listen', run: openBook });
    }
  }
}

function settings(options: Options): void {
  const original = tip.textContent;
  for (const [id, name] of Object.entries(options.languages))
    language.add(new Option(name, id));
  for (const [key, [name, min, max, initial]] of Object.entries(
    options.controls,
  )) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    const value = document.createElement('span');
    input.name = key;
    input.type = 'range';
    input.min = String(min);
    input.max = String(max);
    input.step = '0.01';
    input.defaultValue = String(initial);
    input.setAttribute('aria-description', guidance[key] ?? '');
    input.onfocus = () => {
      tip.textContent = guidance[key] ?? original;
    };
    input.onblur = () => {
      tip.textContent = original;
    };
    value.setAttribute('aria-hidden', 'true');
    const show = () => {
      value.textContent = input.valueAsNumber.toFixed(2);
    };
    input.addEventListener('input', show);
    show();
    label.append(name, input, value);
    controls.append(label);
  }
}

function reset(): void {
  for (const input of controls.querySelectorAll('input')) {
    input.value = input.defaultValue;
    input.dispatchEvent(new Event('input'));
  }
}

async function openBook(): Promise<void> {
  if (dialog.open) return;
  byId('bookRecording').hidden = store.engine?.state !== 'recording';
  dialog.showModal();
  if (books.outputs.length) outputs.scrollIntoView({ block: 'nearest' });
  if (!language.length || setup) {
    await run('Checking Chatterbox…', async () => {
      const options = await api<Options>(path);
      if (!language.length) settings(options);
      setup = options.setup;
      renderBooks(options);
    });
  }
}

function setVoice(next: File | null): void {
  if (next && next.size > 16 * 1024 * 1024)
    throw new Error('Choose a voice sample up to 16 MB.');
  voice = next;
  if (listen.src) URL.revokeObjectURL(listen.src);
  listen.removeAttribute('src');
  if (voice) listen.src = URL.createObjectURL(voice);
  listen.load();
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
  if (!dialog.open) await openBook();
  if (books.active || pending) {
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

/** While the dialog is open, audio belongs to the narrator, never to Whisper. */
export function dropBookFiles(files: File[]): boolean {
  if (!dialog.open && !files.some(isDocument)) return false;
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
    const settings = Object.fromEntries(
      [...controls.querySelectorAll('input')].map((input) => [
        input.name,
        input.valueAsNumber,
      ]),
    );
    const result = await api<Audiobooks>(path, {
      text: text.value,
      title: title.value.trim() || 'Untitled chapter',
      language: language.value,
      model: model.value,
      settings,
      preview: short,
      sample: voice ? await encode(voice) : null,
    });
    renderBooks(result);
  });
}

export function initAudiobooks(): void {
  byId('bookOpen').onclick = ui.emptyBook.onclick = openBook;
  const close = byId('bookClose');
  close.innerHTML = icon('close');
  close.onclick = () => dialog.close();
  dialog.onclose = () =>
    dialog.querySelectorAll('audio').forEach((audio) => audio.pause());
  dialog.addEventListener(
    'play',
    (event) => {
      for (const other of dialog.querySelectorAll('audio'))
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
  byId('bookReset').onclick = reset;
  text.oninput = title.oninput = update;
  preview.onclick = () => generate(true);
  read.onclick = () => generate(false);
  cancel.onclick = () =>
    void run('Cancelling…', async () => {
      if (books.active) await api(`${path}/${books.active.id}/cancel`, {});
    });
  clear.onclick = () => {
    if (
      (voice || title.value || text.value || books.outputs.length) &&
      !confirm(
        'Clear the chapter, voice sample and generated audio from Scribe? Downloaded files will stay on your computer.',
      )
    )
      return;
    void run('Clearing…', async () => {
      await api(path + '/clear', {});
      text.value = title.value = '';
      setVoice(null);
      reset();
    });
  };
}

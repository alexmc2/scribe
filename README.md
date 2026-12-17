# Scribe

**Live meeting transcription that runs on your own computer.** Speech is
transcribed by OpenAI's Whisper model on your NVIDIA graphics card, so nothing
is uploaded and there's no account or API key. Each meeting is saved as one
text file that keeps itself up to date. Recordings you already have (a lecture,
an interview, a voice memo) can be transcribed too. With the optional
[audiobook reader](#creating-an-audiobook), Scribe can also read a document
aloud in a voice you choose.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/recording-dark.webp">
  <img alt="Scribe recording a meeting: finished paragraphs with timestamps, the words still being worked out shown in grey, and the microphone's level in the top bar" src="docs/screenshots/recording-light.webp">
</picture>

## Install

Scribe runs on Linux (Ubuntu, Linux Mint and similar) with an NVIDIA graphics
card.

1. **Graphics driver.** If it isn't installed yet, install the NVIDIA driver
   (Linux Mint: **Driver Manager**; Ubuntu: **Software & Updates → Additional
   Drivers**) and restart. Running `nvidia-smi` should then list your card.

2. **System packages.** Most are probably there already:

   ```bash
   sudo apt install git python3-venv pulseaudio-utils nodejs npm
   ```

3. **Scribe:**

   ```bash
   git clone https://github.com/alexmc2/scribe.git
   cd scribe
   ./install.sh
   ```

The installer checks steps 1 and 2 first and says exactly what's missing. It
then sets up Scribe's Python packages inside the folder (about 2.5 GB), builds
the interface, adds the `scribe` command, and downloads the speech model
(about 1.6 GB). Nothing is changed system-wide, and it's safe to run again.

Open a new terminal afterwards so the `scribe` command is found.

**To update** later: `git pull`, then `./install.sh` again.

## Use

```bash
scribe
```

Scribe opens idle and loads the speech model. Click **Start recording** when
you're ready to record a meeting. You can open past meetings, transcribe
files or create an audiobook without turning on the microphone.

Scribe opens its own window with Chrome or Chromium, or a browser tab at
<http://127.0.0.1:8787>. Only your computer can reach it. Running `scribe`
again brings back the window and leaves any ongoing recording alone.

**Check it can hear you:** next to "Recording" at the top there's a chip for
each input, with level bars that move when you talk.

### Recording a call

Open **Details** (the panel button, top right) and set:

- **Microphone**: your voice. "System default" uses your system's input, and
  falls back to the built-in microphone if that isn't a microphone.
- **Computer audio**: what your computer plays, i.e. the other people on a
  Zoom, Teams or Meet call. Set it to "System default" for calls; leave it
  "Off" for meetings in a room.

With both on, each paragraph is labelled **You** or **Others**. Click a label
to put in someone's name instead; Scribe then offers to change every paragraph
with that label, and later speech from the same input gets the name too. Point
at a paragraph without a label for a button that adds one. Choices are
remembered.

### Past meetings

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/meeting-dark.webp">
  <img alt="A finished meeting in Scribe: the sidebar lists meetings by day, the transcript labels who spoke, and the Details panel shows the input settings, names and terms, and the transcript file with export and delete" src="docs/screenshots/meeting-light.webp">
</picture>

- Select **Meetings**, **Notes** or **Audios** in the sidebar to show or
  hide that section. Scribe remembers your choices in this browser.
  **Search library** searches across all three sections. The number beside
  each heading shows how many items match, even when the section is closed.
- **Meetings** and **Notes** group live transcripts by day. Change **Show as**
  in Details to move one between those sections. **Audios** groups imported
  recordings, their transcripts and the current audiobook and preview.
- To hide one saved transcript, point at it and select **Archive**. Find it
  under **Archived** at the bottom of the library. The arrow at the top of
  the sidebar hides the whole sidebar.
- Click any paragraph to correct it. Enter saves, Escape cancels, and clearing
  a paragraph removes it.
- Point at a paragraph to copy it with the button beside it. **Copy all** at
  the top copies the whole transcript as plain paragraphs. Names are added
  only when more than one person spoke.
- **Pause / Resume** keeps the same meeting and file. **Stop** finishes it;
  **New meeting** finishes it and starts another.
- **Meeting or Notes** (in Details, under "Show as"): a meeting shows when
  each paragraph was said and who said it, and copies and files have them
  too. Notes are the words alone, on screen, when copied and in the file,
  which suits dictating text to paste elsewhere. You can switch a recording
  at any time, and new recordings start as whichever you chose last.
- **Leave out ums and uhs** (in Details, on by default) also drops stutters
  ("It's... It's okay") and pauses ("..."). It's plain rules, so it
  only ever removes words; the names in **Names and terms** keep their
  capitals. Turn it off for word-for-word transcripts.
- In **Details**: **Names and terms** helps spell names, acronyms and jargon.
  **Transcript** shows where the file is, and lets you copy it, download it as
  text or Markdown, archive the meeting, or delete it (it goes to the Trash).
- The switch at the bottom of the sidebar picks a light or dark look, or
  follows your system.

### Transcribing a recording

Click **Transcribe a file** at the top of the sidebar, or drop recordings
anywhere on the window. Most audio and video files work: `.m4a`, `.mp3`,
`.wav`, `.ogg`, `.opus`, `.flac`, `.mp4`, `.mov`, `.webm` and more. They're
transcribed on your computer, one at a time, and nothing is uploaded anywhere.
On the graphics card an hour of audio takes about a minute.

- First choose the part to transcribe. The recording is drawn across the page,
  so the talking stands out from the silence around it: drag the ends in to
  leave out the silence or chat before it starts and after it ends. Click
  anywhere to listen from there, and use **Start here** and **End here** at the
  place you're hearing, or type the times. Then press **Transcribe**. Times in
  the transcript are still times in the recording.
- While a file is being transcribed it's listed under **Audios** with how
  far along it is, and its paragraphs appear as they're worked out. The ✕
  beside it stops it.
- When it's done it waits under **Not saved**: nothing goes in your transcripts
  folder yet. Point at a paragraph to cut it, or everything before or after
  it (the chat before a lesson starts, say). **Undo** in the message at the
  bottom puts it back. Click words to correct them, and change the title. Then
  **Save transcript** writes it to your transcripts folder like a meeting.
- Paragraphs are timed from the start of the recording.
- If Scribe is closed part way through, it carries on from where it got to the
  next time it starts.
- Every part of the recording is transcribed, even quiet voices far from the
  microphone. Long silences can still come out as a stray "Thank you.", which
  you can cut.

From the terminal, `scribe lecture.m4a` adds a recording (to the Scribe that's
already open, if there is one) and transcribes all of it straight away. With
`--no-web` it's also saved straight away, and Scribe quits when it's done.

### Creating an audiobook

**One-time setup.** After installing Scribe, run the following from its folder.
Chatterbox Multilingual needs Python 3.10–3.12 with `venv`, and FFmpeg with
MP3 and AAC encoding. PDF import uses `pdftotext` from `poppler-utils`.

```bash
sudo apt install ffmpeg poppler-utils   # if missing
./install-voice.sh
scribe
```

The installer looks for a compatible Python. To choose one, use
`PYTHON=python3.12 ./install-voice.sh`. It sets up a separate environment
(about 6 GB) and downloads the v3 and v2 weights and companion files (about
5 GB if not already cached). Generation then runs locally. Ordinary
transcription works without this extra install.

**Making a chapter.** If you're already recording, pause before playback.

1. Click **Create audiobook** to open the audiobook page. Paste text or
   import a TXT, Markdown, DOCX or text-based PDF up to 10 MB.
   Check the title and edit the extracted text, especially page numbers,
   headers and columns. Scans need OCR first. Use up to 100,000 characters
   per reading.
2. Choose the language of the text. Keep the built-in voice or use **Choose
   audio** to supply a voice you have permission to clone. Try 5–10 seconds
   of one person speaking clearly without music. WAV, M4A and MP3 work. The
   limit is 16 MB. Scribe uses the opening few seconds and looks for a pause
   before the six-second mark.
3. **Preview** reads about 30 seconds and finishes the current passage.
   Shorter texts play in full. For more expression, raise **Exaggeration**.
   Lower **CFG weight** to try a slower delivery. **Temperature**, **Min P**
   and **Top P** control variation. **Repetition penalty** discourages
   repeated sounds. **Reset** restores all six defaults. Each reading is
   generated afresh, so delivery and pronunciation can vary.
4. **Read chapter** makes one continuous reading in short passages. You can
   switch to **Transcription** or a meeting while it works. Select
   **Reading audiobook…** in the sidebar to check progress or cancel.
   Your draft and voice settings stay in place while you switch pages.
   Use the speaker icon to adjust playback volume and speed. Click **MP3**,
   **M4A** (AAC) or **WAV** to download. All three use the same performance.

**Download before quitting Scribe.** The server keeps the last successful
preview and chapter in private temporary folders until replaced, cleared
or Scribe exits. The original document and sample stay out of meeting
history. Reloading the page resets the editor but leaves the current
reading running. Quitting Scribe cancels it.

### In the terminal

The transcript also prints in the terminal. Press **n** to start a meeting,
**p** to pause or resume, **s** to stop and **q** to quit. Scribe saves before
it exits, including when you close the terminal or press Ctrl+C.

### Options

```
scribe --title "Weekly sync"          title for the first meeting you start
scribe --autostart                    start recording on launch
scribe --no-autostart                 wait for Start recording (the default)
scribe --mic default|off|NAME         choose the microphone
scribe --computer-audio default|off|NAME
scribe --list-inputs                  show the device names you can use above
scribe --model distil-large-v3.5      another Whisper model (default large-v3-turbo)
scribe --language auto                detect the language (default English)
scribe --folder ~/somewhere/else      where transcripts are saved
scribe --open tab|none                browser tab instead of a window, or neither
scribe --no-web                       terminal only
scribe RECORDING...                   transcribe recording files (see above)
```

## Where things are kept

| What                                                   | Where                                     |
| ------------------------------------------------------ | ----------------------------------------- |
| Transcripts, one `.txt` per meeting                    | `~/Documents/Transcripts`                 |
| Scribe's copy of each meeting (for history and search) | `~/Documents/Transcripts/.scribe`         |
| Recordings being transcribed (removed when done)       | `~/Documents/Transcripts/.scribe/uploads` |
| Transcripts of recordings not saved yet                | `~/Documents/Transcripts/.scribe`         |
| Settings                                               | `~/.config/scribe/settings.json`          |
| Log                                                    | `~/.local/state/scribe/scribe.log`        |
| Speech model                                           | `~/.cache/huggingface`                    |
| Optional Chatterbox environment                         | `~/.local/share/scribe/chatterbox`         |

A transcript file is rewritten every few seconds while there's new text, and
when you pause, stop, rename or quit. Saving replaces the file in one step, so
a crash can't leave half a transcript. A meeting where nobody spoke leaves no
file. A transcribed recording gets its file when you save it.

## Troubleshooting

- **Nothing appears when I talk.** Look at the microphone chip's level bars.
  If they don't move, choose your microphone in Details → Microphone (or run
  `scribe --list-inputs`).
- **Details says "on CPU".** The graphics card couldn't be used. Check
  `nvidia-smi` lists your card, then run `./install.sh` again.
- **`scribe` says its environment is broken.** This happens after a system
  upgrade replaces Python. Run `./install.sh` again.

## Uninstall

```bash
rm ~/.local/bin/scribe
rm -rf ~/.config/scribe ~/.local/state/scribe
```

If you installed the audiobook reader, you can also remove its environment
at `~/.local/share/scribe/chatterbox` (or under `$XDG_DATA_HOME`). The
Hugging Face model cache can be shared with other apps.

Then delete the `scribe` folder. Transcripts in `~/Documents/Transcripts` are
left alone; delete them yourself if you want them gone.

## Developing

```
scribe/          Python: audio capture, transcription, saving, the local web server
scribe/web/      the page: index.html and css/ (dist/ is generated from frontend/)
frontend/src/    the page's TypeScript source
tests/           Python tests
```

The TypeScript interface uses [shadcn/ui](https://ui.shadcn.com/) components
for menus, sliders and popovers. The React components in
`frontend/src/components/ui/` use Base UI and Scribe's theme in
`scribe/web/css/controls.css`. The installer builds a local bundle with esbuild in
`scribe/web/dist/`. Git ignores this generated folder.

To rebuild the interface, run

```bash
cd frontend
npm ci                 # on first build or after dependencies change
npm run build          # or: npm run watch
```

Then reload the Scribe window (Ctrl+R). Python changes need Scribe restarted.

Checks:

```bash
.venv/bin/python -m unittest discover -s tests   # Python tests
ruff check scribe tests && ty check              # lint and types (settings in pyproject.toml)
(cd frontend && npm run check)                   # TypeScript types
```

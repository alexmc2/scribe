// The shapes of the data the Python server sends (see scribe/server.py and
// scribe/engine.py). Field names follow the server's snake_case.

export type RecorderState =
  | 'loading'
  | 'ready'
  | 'recording'
  | 'paused'
  | 'error';

/** How a recording reads: a meeting has times and who spoke, notes are the
 * words alone. */
export type Kind = 'meeting' | 'notes';

export interface Block {
  id: number;
  start: number; // seconds since the meeting started
  end: number;
  text: string;
  speaker: string | null;
  closed: boolean;
}

/** The recording a transcript was made from, for transcripts of files. */
export interface Source {
  name: string; // the file's name, e.g. "Interview.m4a"
  duration: number | null; // seconds, when the file says
  done: number; // how far into the recording it's transcribed (seconds)
  finished: boolean;
  start: number; // the part to transcribe, in seconds into the recording
  end: number | null; // null: to the end
  chosen: boolean; // false while it waits for the part to be chosen
}

export interface Session {
  id: string;
  title: string;
  started_at: string; // ISO 8601
  ended_at: string | null;
  model: string;
  inputs: string[];
  txt_name: string;
  archived: boolean; // kept, but left out of the list of meetings
  kind: Kind;
  source: Source | null; // set for transcripts of recording files
  draft: boolean; // a file's transcript not yet saved to the transcripts folder
  blocks: Block[];
  live: boolean;
  elapsed: number;
  path: string; // the readable .txt file, empty until something is saved
}

/** One row in the sidebar's list of meetings. */
export interface MeetingSummary {
  id: string;
  title: string;
  started_at: string;
  ended_at: string | null;
  duration: number;
  words: number;
  txt_name: string;
  archived: boolean;
  kind: Kind;
  source: string | null; // the recording file's name, for transcripts of files
  draft: boolean; // not saved to the transcripts folder yet
  preview: string; // the first words, for untitled meetings
}

/** Where a recording file is in the queue: waiting for the part to transcribe
 * to be chosen, waiting its turn, waiting for a meeting being recorded to stop
 * (without a graphics card), being transcribed, or failed. */
export type FileState =
  | 'ready'
  | 'queued'
  | 'waiting'
  | 'transcribing'
  | 'failed';

/** A recording file in the list of those being transcribed (see files.py). */
export interface FileJob {
  id: string; // its transcript's id
  title: string;
  name: string;
  state: FileState;
  duration: number | null;
  done: number;
  seconds_left: number | null;
  error: string;
  has_text: boolean;
  has_levels: boolean; // its loudness throughout has been measured, to draw it
}

export interface Settings {
  microphone: string; // "default", "off", or a device name
  computer_audio: string;
  vocabulary: string;
  kind: Kind; // what a new recording is
  tidy_speech: 'on' | 'off'; // leave out ums, stutters and pauses
}

export type IconName =
  | 'microphone'
  | 'speaker'
  | 'display'
  | 'headset'
  | 'off'
  | 'default';

/** An input being recorded right now, shown as a chip in the top bar. */
export interface ActiveInput {
  label: string;
  detail: string;
  icon: IconName;
  role: 'microphone' | 'computer';
}

/** One choice in the Microphone or Computer audio picker. */
export interface InputOption {
  value: string;
  label: string;
  detail?: string;
  icon: IconName;
  warning?: boolean;
}

export interface InputChoices {
  microphone: InputOption[];
  computer_audio: InputOption[];
}

/** The recorder's state, sent whole on connect and after recording actions. */
export interface Snapshot {
  state: RecorderState;
  message: string;
  input_error: string | null;
  inputs: ActiveInput[];
  model: string;
  device: string;
  session: Session | null;
  preview: string;
  settings: Settings;
  folder: string;
  last_saved: string | null;
  save_error: string | null;
}

export interface Reading {
  id: string;
  title: string;
  preview: boolean;
  done: number;
  total: number;
}

export interface Audiobooks {
  active: Reading | null;
  outputs: Reading[];
  error: string;
}

/** Live events from /api/events, by name. */
export interface ServerEvents {
  audiobooks: Audiobooks;
  snapshot: Snapshot;
  state: Pick<
    Snapshot,
    | 'state'
    | 'message'
    | 'input_error'
    | 'inputs'
    | 'model'
    | 'device'
    | 'settings'
  >;
  session: { session: Session };
  block: { session_id: string; block: Block };
  preview: { session_id: string; text: string };
  saved: { session_id: string; at: string; path: string };
  save_failed: { session_id: string; message: string };
  levels: { levels: number[] };
  meetings_changed: Record<string, never>;
  deleted: { session_id: string };
  files: { files: FileJob[] };
  file_finished: {
    session_id: string;
    name: string;
    path: string; // empty for a draft
    draft: boolean;
    seconds: number;
  };
  file_failed: { session_id: string; name: string; message: string };
}

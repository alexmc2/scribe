// The sidebar library groups live transcripts by kind and imports by source.
import { memo, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Archive,
  ArchiveRestore,
  AudioLines,
  ChevronDown,
  ChevronLeft,
  FileAudio,
  Headphones,
  NotebookPen,
  UsersRound,
  X,
  type LucideIcon,
} from 'lucide-react';
import { api, errorMessage } from './api.js';
import { openReading } from './audiobooks.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from './components/ui/collapsible.js';
import { ui } from './dom.js';
import { cancelJob, jobStatus, percentDone } from './files.js';
import { clockFormat, dayLabel, duration } from './format.js';
import { closeSidebar, recall, remember, showTranscript } from './layout.js';
import { renderAll } from './render.js';
import { recordingOrPaused, store } from './state.js';
import { toast } from './toast.js';
import { renderTranscript } from './transcript.js';
import type { FileJob, MeetingSummary, Session } from './types.js';

const library = createRoot(ui.meetings);
let reloadTimer = 0;

export function loadMeetingsSoon(delay = 250): void {
  clearTimeout(reloadTimer);
  reloadTimer = window.setTimeout(() => void loadMeetings(), delay);
}

export async function loadMeetings(): Promise<void> {
  try {
    const query = ui.search.value.trim();
    const archived = store.showArchived;
    const answer = await api<{
      meetings: MeetingSummary[];
      archived_count: number;
    }>(
      `/api/meetings?q=${encodeURIComponent(query)}${archived ? '&archived=1' : ''}`,
    );
    // Ignore a late response for another search or archive view.
    if (archived !== store.showArchived || query !== ui.search.value.trim())
      return;
    if (archived && !answer.archived_count) {
      // The last archived meeting was brought back: return to the full list.
      store.showArchived = false;
      return loadMeetings();
    }
    store.meetings = answer.meetings;
    store.archivedCount = answer.archived_count;
    renderMeetings();
  } catch {
    // The connection banner already explains this.
  }
}

function showArchived(show: boolean): void {
  store.showArchived = show;
  store.meetings = [];
  renderMeetings();
  void loadMeetings();
}

function Group({
  label,
  icon: Icon,
  count,
  children,
}: {
  label: string;
  icon: LucideIcon;
  count: number;
  children: ReactNode;
}) {
  const key = 'scribe-library-' + label.toLowerCase();
  return (
    <Collapsible
      className="library-group"
      defaultOpen={recall(key) !== 'collapsed'}
      onOpenChange={(open) => remember(key, open ? null : 'collapsed')}
    >
      <CollapsibleTrigger className="library-toggle">
        <Icon size={16} />
        {label}
        <span className="library-count">{count.toLocaleString()}</span>
        <span className="visually-hidden">
          {count === 1 ? 'item' : 'items'}
        </span>
        <ChevronDown size={15} className="library-chevron" />
      </CollapsibleTrigger>
      <CollapsibleContent className="library-items">
        {count
          ? children
          : !ui.search.value.trim() && (
              <p className="meetings-empty">
                {label === 'Audios'
                  ? 'No audio yet.'
                  : 'No ' + label.toLowerCase() + ' yet.'}
              </p>
            )}
      </CollapsibleContent>
    </Collapsible>
  );
}

// Keep existing transcript rows in place while file progress changes.
const TranscriptRow = memo(function TranscriptRow({
  meeting,
  current,
  live,
}: {
  meeting: MeetingSummary;
  current: boolean;
  live: 'paused' | 'recording' | '';
}) {
  const untitled =
    meeting.source ||
    (meeting.kind === 'notes' ? 'Untitled notes' : 'Untitled meeting');
  const title = meeting.title || meeting.preview || untitled;
  const label = meeting.source
    ? title + ' (from ' + meeting.source + ')'
    : title;
  const started = clockFormat.format(new Date(meeting.started_at));
  const action = meeting.archived ? 'Unarchive' : 'Archive';
  return (
    <div className="meeting-item">
      <button
        type="button"
        className="meeting"
        data-id={meeting.id}
        title={label}
        aria-current={current}
        onClick={() => void openMeeting(meeting.id)}
      >
        <span
          className={meeting.title ? 'meeting-title' : 'meeting-title untitled'}
        >
          {title}
        </span>
        <span className="meeting-meta">
          {live ? (
            <>
              <span className="meeting-live" />
              {started}, {live}
            </>
          ) : meeting.source ? (
            <>
              <FileAudio size={13} />
              {duration(meeting.duration)}
              {meeting.draft && ', not saved yet'}
            </>
          ) : (
            started + ', ' + duration(meeting.duration)
          )}
        </span>
      </button>
      {!live && !meeting.draft && (
        <button
          type="button"
          className="meeting-action"
          title={action}
          aria-label={action + ' ' + label}
          onClick={() => void archiveMeeting(meeting.id, !meeting.archived)}
        >
          {meeting.archived ? (
            <ArchiveRestore size={16} />
          ) : (
            <Archive size={16} />
          )}
        </button>
      )}
    </div>
  );
});

function transcriptRows(items: MeetingSummary[]): ReactNode[] {
  const days = new Map<string, MeetingSummary[]>([['Not saved', []]]);
  for (const item of items) {
    const day = item.draft ? 'Not saved' : dayLabel(new Date(item.started_at));
    if (!days.has(day)) days.set(day, []);
    days.get(day)?.push(item);
  }
  const nodes: ReactNode[] = [];
  for (const [day, entries] of days) {
    if (!entries.length) continue;
    nodes.push(
      <h3 className="day" key={day}>
        {day}
      </h3>,
    );
    for (const meeting of entries) {
      const live = store.live?.id === meeting.id && recordingOrPaused();
      nodes.push(
        <TranscriptRow
          key={meeting.id}
          meeting={meeting}
          current={ui.book.hidden && store.shown?.id === meeting.id}
          live={
            live
              ? store.engine?.state === 'paused'
                ? 'paused'
                : 'recording'
              : ''
          }
        />,
      );
    }
  }
  return nodes;
}

function JobRow({ job, name }: { job?: FileJob; name: string }) {
  const label = job?.title || name.replace(/\.[^.]+$/, '') || name;
  const status = job ? jobStatus(job) : 'Adding…';
  const percent = job ? percentDone(job) : 0;
  const verb =
    job?.state === 'failed'
      ? 'Dismiss'
      : job?.state === 'ready'
        ? 'Remove'
        : 'Stop transcribing';
  return (
    <div
      className="meeting-item job"
      data-id={job?.id}
      data-state={job?.state ?? 'adding'}
    >
      <button
        type="button"
        className="meeting"
        title={name + ': ' + status}
        disabled={!job || (job.state === 'failed' && !job.has_text)}
        aria-current={ui.book.hidden && !!job && store.shown?.id === job.id}
        onClick={() => job && void openMeeting(job.id)}
      >
        <span className="meeting-title">{label}</span>
        <span className="meeting-meta job-status">{status}</span>
        <span className="job-bar" aria-hidden="true">
          <i style={{ width: (percent ?? 0) + '%' }} />
        </span>
      </button>
      {job && (
        <button
          type="button"
          className="meeting-action"
          title={verb}
          aria-label={verb + ' ' + label}
          onClick={() => void cancelJob(job)}
        >
          <X size={16} />
        </button>
      )}
    </div>
  );
}

export function renderMeetings(): void {
  const meetings: MeetingSummary[] = [];
  const notes: MeetingSummary[] = [];
  const audios: MeetingSummary[] = [];
  for (const item of store.meetings) {
    if (item.source) audios.push(item);
    else if (item.kind === 'notes') notes.push(item);
    else meetings.push(item);
  }
  const query = ui.search.value.trim().toLowerCase();
  const matches = (text: string) =>
    !store.showArchived && text.toLowerCase().includes(query);
  const adding = store.adding.filter(matches);
  const jobs = store.files.filter((job) => matches(job.title + ' ' + job.name));
  const readings = store.books.outputs.filter((r) => matches(r.title));
  const audioCount =
    audios.length + adding.length + jobs.length + readings.length;
  library.render(
    <>
      {store.showArchived && (
        <div className="list-head">
          <button
            type="button"
            className="list-back"
            onClick={() => {
              showArchived(false);
              ui.search.focus();
            }}
          >
            <ChevronLeft size={16} />
            All items
          </button>
          <h2>Archived</h2>
        </div>
      )}
      <Group label="Meetings" icon={UsersRound} count={meetings.length}>
        {transcriptRows(meetings)}
      </Group>
      <Group label="Notes" icon={NotebookPen} count={notes.length}>
        {transcriptRows(notes)}
      </Group>
      <Group label="Audios" icon={AudioLines} count={audioCount}>
        {(adding.length > 0 || jobs.length > 0) && (
          <section id="jobs" aria-label="Files being transcribed">
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} name={job.name} />
            ))}
            {adding.map((name, i) => (
              <JobRow key={'adding-' + i} name={name} />
            ))}
          </section>
        )}
        {readings.map((r) => (
          <button
            type="button"
            key={r.id}
            className="meeting reading"
            onClick={() => void openReading(r.id)}
          >
            <span className="meeting-title">{r.title}</span>
            <span className="meeting-meta">
              <Headphones size={13} />
              {r.preview ? 'Opening preview' : 'Audiobook'}
            </span>
          </button>
        ))}
        {transcriptRows(audios)}
      </Group>
      {query && !meetings.length && !notes.length && !audioCount && (
        <p className="meetings-empty" role="status">
          No matching items.
        </p>
      )}
      {!store.showArchived && store.archivedCount > 0 && (
        <button
          type="button"
          className="archived-link"
          onClick={() => {
            showArchived(true);
            ui.search.focus();
          }}
        >
          <Archive size={15} />
          Archived ({store.archivedCount.toLocaleString()})
        </button>
      )}
    </>,
  );
}

/** Archive a meeting or bring it back. It stays open if it's on screen. */
export async function archiveMeeting(
  id: string,
  archived: boolean,
  undoable = true,
): Promise<void> {
  try {
    await api<Session>(`/api/meetings/${id}/archive`, { archived });
  } catch (error) {
    toast(errorMessage(error), true);
    return;
  }
  for (const session of new Set([store.shown, store.live])) {
    if (session?.id === id) session.archived = archived;
  }
  // Take it off the list now rather than waiting for the reload.
  store.meetings = store.meetings.filter((m) => m.id !== id);
  store.archivedCount = Math.max(0, store.archivedCount + (archived ? 1 : -1));
  renderAll();
  void loadMeetings();
  const undo = undoable
    ? { label: 'Undo', run: () => void archiveMeeting(id, !archived, false) }
    : undefined;
  toast(
    archived
      ? 'Archived. It’s kept under “Archived” at the end of the list.'
      : 'Back in the library.',
    false,
    undo,
  );
}

export async function openMeeting(id: string): Promise<void> {
  closeSidebar();
  showTranscript();
  if (store.live?.id === id) {
    store.shown = store.live;
  } else {
    try {
      store.shown = await api<Session>(`/api/meetings/${id}`);
    } catch (error) {
      toast(errorMessage(error), true);
      return;
    }
  }
  renderTranscript();
  renderAll();
}

/** Take a deleted meeting off the screen, falling back to the live one. */
export function forgetMeeting(id: string): void {
  store.meetings = store.meetings.filter((m) => m.id !== id);
  if (store.live?.id === id) store.live = null;
  if (store.shown?.id === id) {
    store.shown = store.live;
    renderTranscript();
  }
  renderAll();
}

export function initMeetings(): void {
  ui.search.addEventListener('input', () => loadMeetingsSoon(200));
}

// Typed handles on the page's fixed elements (see scribe/web/index.html).

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`The page is missing #${id}`);
  return element as T;
}

/** The first descendant matching a selector; it must exist. */
export function child<T extends Element = HTMLElement>(
  parent: ParentNode,
  selector: string,
): T {
  const element = parent.querySelector<T>(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  return element;
}

export const ui = {
  app: byId('app'),
  sidebar: byId('sidebar'),
  sidebarToggle: byId<HTMLButtonElement>('sidebarToggle'),
  sidebarClose: byId<HTMLButtonElement>('sidebarClose'),
  search: byId<HTMLInputElement>('search'),
  addFileButton: byId<HTMLButtonElement>('addFileButton'),
  fileInput: byId<HTMLInputElement>('fileInput'),
  jobs: byId('jobs'),
  meetings: byId('meetings'),
  folderButton: byId<HTMLButtonElement>('folderButton'),

  main: byId('main'),
  chrome: byId('chrome'),
  statusLabel: byId('statusLabel'),
  statusTime: byId('statusTime'),
  listening: byId('listening'),
  primaryButton: byId<HTMLButtonElement>('primaryButton'),
  stopButton: byId<HTMLButtonElement>('stopButton'),
  newButton: byId<HTMLButtonElement>('newButton'),
  backButton: byId<HTMLButtonElement>('backButton'),
  copyAllButton: byId<HTMLButtonElement>('copyAllButton'),
  banner: byId('banner'),

  scroller: byId('scroller'),
  sheet: byId('sheet'),
  title: byId<HTMLInputElement>('title'),
  meta: byId('meta'),
  docProgress: byId('docProgress'),
  docProgressFill: byId('docProgressFill'),
  draftBar: byId('draftBar'),
  saveDraftButton: byId<HTMLButtonElement>('saveDraftButton'),
  trim: byId('trim'),
  trimWave: byId('trimWave'),
  trimTrack: byId('trimTrack'),
  trimBars: byId('trimBars'),
  trimShadeBefore: byId('trimShadeBefore'),
  trimShadeAfter: byId('trimShadeAfter'),
  trimPlayhead: byId('trimPlayhead'),
  trimStartHandle: byId('trimStartHandle'),
  trimEndHandle: byId('trimEndHandle'),
  trimLoading: byId('trimLoading'),
  trimTotal: byId('trimTotal'),
  trimPlay: byId<HTMLButtonElement>('trimPlay'),
  trimNow: byId('trimNow'),
  trimFrom: byId<HTMLInputElement>('trimFrom'),
  trimTo: byId<HTMLInputElement>('trimTo'),
  trimFromHere: byId<HTMLButtonElement>('trimFromHere'),
  trimToHere: byId<HTMLButtonElement>('trimToHere'),
  trimSummary: byId('trimSummary'),
  trimStart: byId<HTMLButtonElement>('trimStart'),
  trimAudio: byId<HTMLAudioElement>('trimAudio'),
  rows: byId('rows'),
  speakerNames: byId<HTMLDataListElement>('speakerNames'),
  liveRow: byId('liveRow'),
  preview: byId('preview'),
  empty: byId('empty'),
  emptyText: byId('emptyText'),
  emptyButton: byId<HTMLButtonElement>('emptyButton'),
  emptyFileButton: byId<HTMLButtonElement>('emptyFileButton'),
  emptyBook: byId<HTMLButtonElement>('emptyBook'),
  emptyHint: byId('emptyHint'),
  jumpButton: byId<HTMLButtonElement>('jumpButton'),

  panel: byId('panel'),
  panelToggle: byId<HTMLButtonElement>('panelToggle'),
  panelClose: byId<HTMLButtonElement>('panelClose'),
  vocabForm: byId<HTMLFormElement>('vocabForm'),
  vocabText: byId<HTMLTextAreaElement>('vocabText'),
  vocabSave: byId<HTMLButtonElement>('vocabSave'),
  tidyToggle: byId<HTMLInputElement>('tidyToggle'),
  kindPicker: byId('kindPicker'),
  kindHint: byId('kindHint'),
  fileSection: byId('fileSection'),
  filePath: byId('filePath'),
  archiveButton: byId<HTMLButtonElement>('archiveButton'),
  deleteButton: byId<HTMLButtonElement>('deleteButton'),
  deleteConfirm: byId('deleteConfirm'),
  deleteQuestion: byId('deleteQuestion'),
  deleteCancel: byId<HTMLButtonElement>('deleteCancel'),
  deleteYes: byId<HTMLButtonElement>('deleteYes'),
  engine: byId('engine'),

  dropzone: byId('dropzone'),
  scrim: byId('scrim'),
  toast: byId('toast'),
};

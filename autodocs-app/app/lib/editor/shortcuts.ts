/** The editor's keyboard shortcuts, kept apart from what they do. */
export type Command =
  | 'setA' | 'setB' | 'create' | 'toggle' | 'toEnd' | 'delete' | 'inactivityBack' | 'inactivityForward'
  | 'previousKeyframe' | 'nextKeyframe' | 'seek' | 'focus' | 'escape'
  | 'eventStart' | 'eventEnd' | 'help';

export interface KeyPress { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; }

const PLAIN: Record<string, Command> = {
  a: 'setA', b: 'setB', c: 'create', ' ': 'toggle', End: 'toEnd', Delete: 'delete',
  ArrowUp: 'previousKeyframe', ArrowDown: 'nextKeyframe', s: 'seek', f: 'focus', Escape: 'escape',
  q: 'eventStart', e: 'eventEnd', '?': 'help',
};

/** What the help window says. `edits` marks what someone with "View only" cannot use. */
export const SHORTCUTS: Array<{ keys: string; text: string; commands: Command[]; edits?: true }> = [
  { keys: 'Space', text: 'Play or pause', commands: ['toggle'] },
  { keys: 'Q', text: 'Go to the start of the event', commands: ['eventStart'] },
  { keys: 'E', text: 'Go to the last item in the event', commands: ['eventEnd'] },
  { keys: 'Up, Down', text: 'Previous or next start or end of an annotation', commands: ['previousKeyframe', 'nextKeyframe'] },
  { keys: 'Ctrl + Left, Ctrl + Right', text: 'Previous or next activity after a pause', commands: ['inactivityBack', 'inactivityForward'] },
  { keys: 'S', text: 'Go to a time', commands: ['seek'] },
  { keys: 'End', text: 'Play the last second of the recording', commands: ['toEnd'] },
  { keys: 'F', text: 'Show only the selected event', commands: ['focus'] },
  { keys: 'A, B', text: 'Set marker A or B at the playhead', commands: ['setA', 'setB'], edits: true },
  { keys: 'C', text: 'Create an annotation from A to B', commands: ['create'], edits: true },
  { keys: 'Delete', text: 'Delete the annotation (press twice)', commands: ['delete'], edits: true },
  { keys: '+, -', text: 'Zoom the timeline', commands: [] },
  { keys: 'Escape', text: 'Clear the selection and the markers', commands: ['escape'] },
  { keys: '?', text: 'Show this help', commands: ['help'] },
];

export const MOUSE_HINTS: Array<[string, string]> = [
  ['Click in the List', 'Go to the last item in the event'],
  ['Right-click in the List', 'Menu to go to the start of the event'],
  ['Ctrl + wheel on the timeline', 'Zoom'],
  ['Shift + wheel on the timeline', 'Scroll'],
];

export function commandFor({ key, ctrlKey, metaKey, altKey }: KeyPress): Command | null {
  const name = key.length === 1 ? key.toLowerCase() : key;
  if (altKey) return null;
  if (ctrlKey || metaKey) return name === 'ArrowLeft' ? 'inactivityBack' : name === 'ArrowRight' ? 'inactivityForward' : null;
  return PLAIN[name] ?? null;
}

/** True when the key belongs to the focused control rather than the editor. */
export function isTypingTarget(target: EventTarget | null, key: string): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest('dialog, textarea, select, [contenteditable="true"]')) return true;
  if (target instanceof HTMLInputElement && !['radio', 'checkbox', 'range'].includes(target.type)) return true;
  // Space and Enter press the focused button.
  return key === ' ' && target.closest('button, input, a') !== null;
}

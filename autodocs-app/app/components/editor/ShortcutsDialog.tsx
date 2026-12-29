import { Modal } from '@/app/components/Modal';
import { MOUSE_HINTS, SHORTCUTS } from '@/app/lib/editor/shortcuts';

/** Explains the keys of the session editor. */
export function ShortcutsDialog({ readOnly, onClose }: { readOnly: boolean; onClose: () => void }) {
  const row = (keys: string, text: string) => (
    <div key={keys} className="contents">
      <dt className="font-mono text-xs text-primary">{keys}</dt>
      <dd>{text}</dd>
    </div>
  );
  const list = 'grid grid-cols-[12rem_1fr] items-baseline gap-x-4 gap-y-1.5';
  return (
    <Modal title="Keyboard shortcuts" onClose={onClose}>
      <div className="space-y-4 text-sm">
        <dl className={list}>{SHORTCUTS.filter((entry) => !(readOnly && entry.edits)).map((entry) => row(entry.keys, entry.text))}</dl>
        <h3 className="border-t border-border pt-3 text-muted-foreground">Mouse</h3>
        <dl className={list}>{MOUSE_HINTS.map(([keys, text]) => row(keys, text))}</dl>
        <p className="text-xs text-muted-foreground">&ldquo;The event&rdquo; is the selected annotation, or the one at the playhead. The keys do nothing while you type in a text field.</p>
      </div>
    </Modal>
  );
}

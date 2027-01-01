"use client";

import { mdiDownload } from '@mdi/js';
import { IconArrowLeft, IconFocus2, IconKeyboard, IconLoader2, IconShare, IconSparkles, IconTrash } from '@tabler/icons-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InferenceLog } from '@/app/components/InferenceLog';
import { AnalysisDialog } from '@/app/components/AnalysisDialog';
import { MdiIcon } from '@/app/components/MdiIcon';
import { Modal } from '@/app/components/Modal';
import { UploadProgressPanel } from '@/app/components/UploadProgressPanel';
import type { Annotation } from '@/app/lib/annotations/types';
import { messageOf, request } from '@/app/lib/editor/api';
import type { CastEvent } from '@/app/lib/cast/parse';
import { windowSizes } from '@/app/lib/editor/window-size';
import { isLiveId, layerToOpen, liveKey, liveTimelines, savedCounterpart } from '@/app/lib/editor/live';
import { forgetSession, readResumePoint, saveResumePoint } from '@/app/lib/editor/resume';
import { commandFor, isTypingTarget, type Command } from '@/app/lib/editor/shortcuts';
import { annotationAt, formatTime, lastItemTime, neighbourKeyframe, skipInactivity } from '@/app/lib/editor/timeline';
import { buildTree, pathTo } from '@/app/lib/editor/tree';
import { usePlayback } from '@/app/lib/editor/use-playback';
import { useSessionEditor, type SessionEditor } from '@/app/lib/editor/use-session-editor';
import { useAnalysisJobs } from '@/app/lib/use-analysis-jobs';
import { AnnotationForm } from './AnnotationForm';
import { AnnotationTree } from './AnnotationTree';
import { EventContent } from './EventContent';
import { HistoryList } from './HistoryList';
import { LiveAnnotationDetails, LiveAnnotations } from './LiveAnnotations';
import { ProvenanceLegend } from './ProvenanceBadge';
import { EventGraph, GoalMap } from './SessionGraphs';
import { StepsPerTool } from './StepsPerTool';
import { ShareDialog } from './ShareDialog';
import { ShortcutsDialog } from './ShortcutsDialog';
import { TerminalView } from './TerminalView';
import { Timeline } from './Timeline';
import { Transport, type TransportActions } from './Transport';

type Tab = 'annotation' | 'tree' | 'content' | 'history';
type View = 'replay' | 'events' | 'goals' | 'tools';
/** One and the same empty list, so that nothing is calculated again while the recording loads. */
const NO_EVENTS: CastEvent[] = [];
const VIEWS: [View, string][] = [['replay', 'Replay'], ['events', 'Event graph'], ['goals', 'Goal map'], ['tools', 'Steps per tool']];
const TABS: Array<[Tab, string]> = [['annotation', 'Annotation'], ['tree', 'Tree'], ['content', 'Content'], ['history', 'History']];
const headerButton = 'inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm hover:bg-accent';

/** The page that replays a recording and edits its annotations. */
export function SessionEditorView({ sessionId }: { sessionId: string }) {
  const editor = useSessionEditor(sessionId);
  const router = useRouter();

  useEffect(() => {
    if (editor.loadError?.status === 401) router.replace('/login');
  }, [editor.loadError, router]);

  if (!editor.session) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-4 bg-background">
        {editor.loadError ? (
          <>
            <p role="alert" className="text-destructive">{editor.loadError.message}</p>
            <Link href="/home" className={headerButton}>Back to sessions</Link>
          </>
        ) : <p className="flex items-center gap-2 text-muted-foreground"><IconLoader2 className="animate-spin" /> Opening the session…</p>}
      </main>
    );
  }
  return <Workspace editor={editor} session={editor.session} />;
}

function Workspace({ editor, session }: { editor: SessionEditor; session: NonNullable<SessionEditor['session']> }) {
  const { actions, layers, recording } = editor;
  const router = useRouter();
  const readOnly = !session.access.canAnnotate;
  const durationMs = recording?.durationMs ?? session.durationSeconds * 1000;
  const playback = usePlayback(durationMs);
  const { timeMs, seek, pause, play } = playback;

  const [chosenLayerId, setLayerId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [rangeA, setRangeA] = useState<number | null>(null);
  const [rangeB, setRangeB] = useState<number | null>(null);
  const [focusing, setFocusing] = useState(false);
  const [hideMuted, setHideMuted] = useState(false);
  const [tab, setTab] = useState<Tab>('annotation');
  const [view, setView] = useState<View>('replay');
  const [dialog, setDialog] = useState<'analysis' | 'share' | 'delete' | 'shortcuts' | null>(null);
  const [seeking, setSeeking] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [resumedAt, setResumedAt] = useState<number | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // The playhead position at which an empty range was refused; the hint goes once that changes.
  const [emptyAt, setEmptyAt] = useState<number | null>(null);
  const textReference = useRef<HTMLTextAreaElement>(null);
  const focusNewText = useRef<string | null>(null);

  /** Jobs whose saved timeline has been read, so the live one is no longer needed. */
  const [savedJobs, setSavedJobs] = useState<string[]>([]);
  const jobs = useAnalysisJobs({
    sessionId: session.id,
    onJobSaved: (jobId) => void editor.reload().then(() => setSavedJobs((current) => [...current, jobId])).catch(() => undefined),
  });
  const ownJobs = jobs.jobs.filter((job) => job.sessionId === session.id);

  // What a running model has made so far is one more timeline, everywhere in the editor.
  const liveJobs = ownJobs.filter((job) => !savedJobs.includes(job.id));
  const live = useMemo(
    () => liveTimelines(liveJobs, durationMs),
    // The jobs are new objects after every poll; the key says whether anything changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveKey(liveJobs), durationMs],
  );
  const shownLayers = useMemo(() => [...layers, ...live.map((timeline) => timeline.layer)], [layers, live]);
  const shownAnnotations = useMemo(() => [...session.annotations, ...live.flatMap((timeline) => timeline.annotations)], [session.annotations, live]);
  const layerId = shownLayers.some((layer) => layer.id === chosenLayerId) ? chosenLayerId : layerToOpen(layers, session.annotations);
  const layerIsLive = isLiveId(layerId);

  // Work goes on in the last stored timeline when a live one is open.
  const [storedLayerId, setStoredLayerId] = useState(layerId);
  if (!layerIsLive && layerId !== storedLayerId) setStoredLayerId(layerId);

  const selected = shownAnnotations.find((annotation) => annotation.id === selectedId) ?? null;
  const layerAnnotations = useMemo(() => shownAnnotations.filter((annotation) => annotation.layerId === layerId), [shownAnnotations, layerId]);
  /** The branches the selected annotation lies in, from the outermost to the closest. */
  const around = useMemo(
    () => (selected ? pathTo(buildTree(shownAnnotations.filter((annotation) => annotation.layerId === selected.layerId)), selected.id) : []),
    [shownAnnotations, selected],
  );
  const openLive = live.find((timeline) => timeline.layer.id === layerId);
  const liveOfSelected = live.find((timeline) => timeline.layer.id === selected?.layerId);
  const hasMarkers = rangeA !== null && rangeB !== null && rangeB > rangeA;
  // What "the selected event" means: the selected annotation, otherwise A to E.
  const range = selected ? { startMs: selected.startMs, endMs: selected.endMs } : hasMarkers ? { startMs: rangeA, endMs: rangeB } : null;
  const focus = focusing ? range : null;
  const events = useMemo(
    () => (recording && range ? recording.events.filter((event) => event.timeMs >= range.startMs && event.timeMs <= range.endMs) : []),
    // The range object is new on every render; its ends are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recording, range?.startMs, range?.endMs],
  );

  // Show a model's work as soon as it begins, once per job and not while someone edits.
  const newestLive = live.findLast((timeline) => timeline.running)?.layer.id ?? null;
  const [followedLive, setFollowedLive] = useState<string | null>(null);
  if (newestLive && newestLive !== followedLive) {
    setFollowedLive(newestLive);
    if (!selected) setLayerId(newestLive);
  }

  // When the result is saved it becomes a timeline of its own; stay with it.
  const [knownLayers, setKnownLayers] = useState(layers);
  if (knownLayers !== layers) {
    setKnownLayers(layers);
    const added = layers.findLast((layer) => !knownLayers.some((known) => known.id === layer.id) && session.annotations.some((annotation) => annotation.layerId === layer.id));
    if (added && isLiveId(chosenLayerId)) {
      setLayerId(added.id);
      if (selectedId && isLiveId(selectedId)) setSelectedId(savedCounterpart(selectedId, session.annotations.filter((annotation) => annotation.layerId === added.id))?.id ?? null);
    }
  }

  // Continue where this browser stopped last time, once the length is known.
  const restored = useRef(false);
  const windows = useMemo(() => (recording ? windowSizes(recording) : []), [recording]);
  const ready = recording !== null || session.recordingSource === 'missing';
  useEffect(() => {
    if (!ready || restored.current) return;
    restored.current = true;
    const point = readResumePoint(session.id);
    if (!point) return;
    // An empty timeline is no place to continue: finished analyses are in their own.
    if (point.layerId && session.annotations.some((annotation) => annotation.layerId === point.layerId)) setLayerId((current) => current ?? point.layerId);
    if (point.timeMs > 0 && point.timeMs < durationMs) { seek(point.timeMs); setResumedAt(point.timeMs); }
  }, [ready, session.id, session.annotations, durationMs, seek]);

  const savedSecond = Math.floor(timeMs / 1000);
  useEffect(() => {
    if (restored.current) saveResumePoint({ id: session.id, title: session.title }, { timeMs: savedSecond * 1000, layerId: layerIsLive ? null : layerId });
  }, [session.id, session.title, savedSecond, layerId, layerIsLive]);

  const select = useCallback((annotation: Annotation) => {
    setSelectedId(annotation.id);
    setLayerId(annotation.layerId);
    setConfirmingDelete(false);
    setTab((current) => (current === 'history' ? 'annotation' : current));
  }, []);

  /** Moving to an event also selects it. Its last item shows the terminal when the event was finished. */
  const jumpToStart = (annotation: Annotation) => { select(annotation); pause(); seek(annotation.startMs); };
  const jumpToLastItem = (annotation: Annotation) => { select(annotation); pause(); seek(lastItemTime(recording?.events ?? [], annotation)); };

  /** One entry of the recording back or forward; at either end there is none. */
  const stepTo = (entry: { timeMs: number } | undefined) => { if (entry) { pause(); seek(entry.timeMs); } };

  const create = async () => {
    // A running model's timeline is not editable: new annotations go to a stored one.
    const target = layers.some((layer) => layer.id === storedLayerId) ? storedLayerId : layerToOpen(layers, session.annotations);
    if (readOnly || !target) return;
    const first = rangeA ?? 0;
    const second = rangeB ?? timeMs;
    if (first === second) { setEmptyAt(timeMs); return; }
    pause();
    const created = await actions.createAnnotation({ layerId: target, startMs: Math.min(first, second), endMs: Math.max(first, second), text: '', depth: 0, mark: null, outcome: null, program: null });
    if (!created) return;
    setEmptyAt(null);
    setRangeA(null);
    setRangeB(null);
    focusNewText.current = created.id;
    setLayerId(created.layerId);
    setSelectedId(created.id);
    setTab('annotation');
  };

  useEffect(() => {
    if (selected && focusNewText.current === selected.id && tab === 'annotation') {
      focusNewText.current = null;
      textReference.current?.focus();
    }
  }, [selected, tab]);

  /** The selected annotation, or else the one under the playhead in the active timeline. */
  const underPlayhead = layerId ? annotationAt(shownAnnotations, layerId, timeMs) : null;
  const deletionTarget = [selected ?? underPlayhead].find((annotation) => annotation && !isLiveId(annotation.id)) ?? null;
  const removeSelected = () => {
    if (!selected || isLiveId(selected.id)) return;
    setConfirmingDelete(false);
    setSelectedId(null);
    void actions.deleteAnnotation(selected.id);
  };

  const toggleFocus = () => {
    setView('replay');
    if (!focusing) {
      const target = range ?? underPlayhead;
      if (!target) return;
      if (!range && underPlayhead) setSelectedId(underPlayhead.id);
      pause();
      if (timeMs < target.startMs || timeMs > target.endMs) seek(target.endMs);
    }
    setFocusing(!focusing);
  };

  const transport: TransportActions = {
    inactivity: (direction) => seek(skipInactivity(recording?.events ?? [], timeMs, direction, durationMs)),
    keyframe: (direction) => {
      const frame = neighbourKeyframe(layerAnnotations, timeMs, direction);
      if (frame !== null) { pause(); seek(frame); }
    },
    setA: () => { setSelectedId(null); setRangeA(timeMs); if (rangeB !== null && rangeB < timeMs) setRangeB(null); },
    setB: () => { setSelectedId(null); setRangeB(timeMs); if (rangeA !== null && rangeA > timeMs) setRangeA(null); },
    create: () => void create(),
    openSeek: setSeeking,
  };

  const run: Record<Command, () => void> = {
    setA: () => { if (!readOnly) transport.setA(); },
    setB: () => { if (!readOnly) transport.setB(); },
    create: transport.create,
    toggle: playback.toggle,
    toEnd: () => play(Math.max(0, durationMs - 1000)),
    delete: () => {
      if (readOnly || !deletionTarget) return;
      // The first press asks, the second deletes.
      if (confirmingDelete && selected) removeSelected();
      else { select(deletionTarget); setTab('annotation'); setConfirmingDelete(true); }
    },
    inactivityBack: () => transport.inactivity(-1),
    inactivityForward: () => transport.inactivity(1),
    previousKeyframe: () => transport.keyframe(-1),
    nextKeyframe: () => transport.keyframe(1),
    seek: () => setSeeking(true),
    focus: toggleFocus,
    eventStart: () => { const target = selected ?? underPlayhead; if (target) jumpToStart(target); },
    eventEnd: () => { const target = selected ?? underPlayhead; if (target) jumpToLastItem(target); },
    previousEntry: () => stepTo(recording?.events.findLast((event) => event.timeMs < timeMs)),
    nextEntry: () => stepTo(recording?.events.find((event) => event.timeMs > timeMs)),
    help: () => setDialog('shortcuts'),
    escape: () => { setSelectedId(null); setFocusing(false); setConfirmingDelete(false); setRangeA(null); setRangeB(null); setSeeking(false); },
  };
  const commands = useRef(run);
  useEffect(() => { commands.current = run; });
  useEffect(() => {
    const press = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target, event.key)) return;
      const command = commandFor(event);
      if (!command) return;
      event.preventDefault();
      commands.current[command]();
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, []);

  const deleteSession = async () => {
    setDeleteError(null);
    try {
      await request('DELETE', editor.base);
      forgetSession(session.id);
      router.replace('/home');
    } catch (error) {
      setDeleteError(messageOf(error));
    }
  };

  return (
    <main className="flex h-screen min-w-[56rem] flex-col gap-2 bg-background p-3">
      <header className="flex flex-wrap items-center gap-2">
        <Link href="/home" className={headerButton}><IconArrowLeft size={16} /> Sessions</Link>
        <h1 className="min-w-0 flex-1 truncate text-base" title={session.title}>{session.title}</h1>
        {readOnly
          ? <span className="rounded border border-border px-2 py-1 text-xs text-muted-foreground">View only</span>
          : <span role="status" className={`text-xs ${editor.saveState === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{editor.saveState === 'saving' ? 'Saving…' : editor.saveState === 'failed' ? 'Last change not saved' : editor.saveState === 'unsaved' ? 'Not saved yet' : 'All changes saved'}</span>}
        {!readOnly && session.recordingSource !== 'missing' && <button type="button" onClick={() => setDialog('analysis')} className={headerButton}><IconSparkles size={16} /> Run a model</button>}
        <InferenceLog jobs={ownJobs} />
        <button type="button" onClick={() => setDialog('shortcuts')} title="Keyboard shortcuts (?)" className={headerButton}><IconKeyboard size={16} /> Shortcuts</button>
        {session.access.isOwner && <button type="button" onClick={() => setDialog('share')} className={headerButton}><IconShare size={16} /> Share</button>}
        {session.recordingSource !== 'missing' && (
          <>
            <a href={`${editor.base}/recording`} download className={headerButton} title="The recording without annotations"><MdiIcon path={mdiDownload} size={16} /> .cast</a>
            <a href={`${editor.base}/recording?annotations=1`} download className={headerButton} title="The recording with all timelines and who made each annotation"><MdiIcon path={mdiDownload} size={16} /> Annotated .cast</a>
          </>
        )}
        {session.access.isOwner && <button type="button" onClick={() => setDialog('delete')} aria-label="Delete session" title="Delete session" className={`${headerButton} text-destructive`}><IconTrash size={16} /></button>}
      </header>

      {editor.errorMessage && (
        <p role="alert" className="flex justify-between rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {editor.errorMessage}<button type="button" onClick={editor.dismissError} className="underline">Dismiss</button>
        </p>
      )}
      {editor.loadError && <p role="alert" className="text-sm text-destructive">{editor.loadError.message}</p>}
      {resumedAt !== null && (
        <p className="flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-1.5 text-sm">
          Continued where you left off, at {formatTime(resumedAt)}.
          <button type="button" onClick={() => { seek(0); setResumedAt(null); }} className="underline">Start from the beginning</button>
          <button type="button" onClick={() => setResumedAt(null)} className="underline">Dismiss</button>
        </p>
      )}
      {session.recordingSource === 'reconstructed' && <p className="text-xs text-amber-300">The original file was not kept for this older session. The replay is rebuilt from its stored events, without colours or exact layout.</p>}
      {emptyAt === timeMs && !hasMarkers && <p role="alert" className="text-xs text-amber-200">The range is empty. Move the playhead, or set markers A and E apart, then annotate.</p>}
      {ownJobs.length > 0 && (
        // Progress scrolls in its own box, so that the editor stays usable while a model runs.
        <div className="max-h-[20vh] shrink-0 space-y-2 overflow-y-auto">
          {ownJobs.map((job) => <LiveAnnotations key={job.id} job={job} onSeek={seek} />)}
          {ownJobs.map((job) => (
            <UploadProgressPanel key={job.id} job={job} isBusy={jobs.busyJobIds.has(job.id)} onControl={(action) => void jobs.controlJob(job.id, action)} onDelete={() => void jobs.deleteJob(job.id)} onDismiss={() => jobs.dismissJob(job.id)} />
          ))}
        </div>
      )}
      {jobs.errorMessage && <p role="alert" className="text-xs text-destructive">{jobs.errorMessage}</p>}

      <div className="flex min-h-[10rem] flex-1 gap-2">
        <section aria-label={VIEWS.find(([id]) => id === view)![1]} className="flex min-w-0 flex-1 flex-col gap-2">
          <div role="group" aria-label="View" className="flex gap-1 text-sm">
            {VIEWS.map(([id, label]) => (
              <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}
                className={`rounded-lg border px-3 py-1 ${view === id ? 'border-primary bg-primary/15' : 'border-border text-muted-foreground hover:bg-accent'}`}>{label}</button>
            ))}
          </div>
          {view !== 'replay' ? (
            <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-card p-4">
              {layerAnnotations.length === 0
                ? <p className="text-sm text-muted-foreground">This timeline has no annotations yet.</p>
                : view === 'events'
                ? <EventGraph key={layerId} annotations={layerAnnotations} events={recording?.events ?? []} selectedId={selectedId} onSelect={jumpToLastItem} />
                : view === 'tools'
                ? <StepsPerTool key={layerId} annotations={layerAnnotations} selectedId={selectedId} onSelect={jumpToLastItem} />
                : <GoalMap key={layerId} annotations={layerAnnotations} events={recording?.events ?? []} selectedId={selectedId} onSelect={jumpToLastItem} />}
            </div>
          ) : recording
            ? <TerminalView recording={recording} timeMs={timeMs} focus={focus} hideMuted={hideMuted} />
            : <div className="flex flex-1 items-center justify-center rounded-lg border border-border text-sm text-muted-foreground">{session.recordingSource === 'missing' ? 'No terminal recording was stored for this session.' : 'Loading the recording…'}</div>}
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <button type="button" onClick={toggleFocus} aria-pressed={focusing} disabled={!focusing && !range && !underPlayhead}
              className={`${headerButton} disabled:opacity-40 ${focusing ? 'border-amber-300 bg-amber-300/15' : ''}`}><IconFocus2 size={16} /> Show only the selected event (F)</button>
            {focusing && (
              <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={hideMuted} onChange={(event) => setHideMuted(event.target.checked)} /> Hide the rest completely</label>
            )}
            {range && recording && <button type="button" onClick={() => { setView('replay'); play(range.startMs, range.endMs); }} className={headerButton}>Play this event</button>}
            {focusing && !range && <span className="text-xs text-muted-foreground">Select an annotation or set A and E.</span>}
          </div>
        </section>

        <aside className="flex w-[26rem] shrink-0 flex-col rounded-lg border border-border bg-card">
          <div role="tablist" className="flex border-b border-border">
            {TABS.map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
                className={`flex-1 border-b-2 py-2 text-sm ${tab === id ? 'border-primary' : 'border-transparent text-muted-foreground'}`}>{label}</button>
            ))}
          </div>
          <div role="tabpanel" className="min-h-0 flex-1 overflow-auto p-3">
            {tab === 'annotation' && around.length > 0 && (
              <nav aria-label="Part of" className="mb-3 space-y-0.5 text-xs">
                <span className="text-muted-foreground">Part of</span>
                {around.map((annotation, level) => (
                  <button key={annotation.id} type="button" onClick={() => jumpToLastItem(annotation)} style={{ paddingLeft: level * 12 }} className="block w-full truncate text-left text-primary hover:underline">{annotation.text || 'No text yet'}</button>
                ))}
              </nav>
            )}
            {tab === 'annotation' && (selected && liveOfSelected
              ? <LiveAnnotationDetails annotation={selected} timeline={liveOfSelected} />
              : selected
              ? <AnnotationForm sessionId={session.id} key={selected.id} annotation={selected} actions={actions} readOnly={readOnly} timeMs={timeMs} durationMs={durationMs} textReference={textReference} confirmingDelete={confirmingDelete} onAskDelete={setConfirmingDelete} onDelete={removeSelected} />
              : <div className="space-y-3 text-sm text-muted-foreground">
                  {openLive && <LiveAnnotationDetails annotation={openLive.annotations.at(-1)!} timeline={openLive} heading={`Newest of ${openLive.annotations.length}`} />}
                  <p>{readOnly ? 'Select an annotation on the timeline to read it.' : 'Select an annotation on the timeline, or mark a new one: Shift+A where it starts, Shift+E where it ends, then C.'}</p>
                  <ProvenanceLegend />
                </div>)}
            {tab === 'tree' && <AnnotationTree key={layerId} annotations={layerAnnotations} selectedId={selectedId} follow={layerIsLive} onSelect={jumpToLastItem} onSeekToStart={jumpToStart} />}
            {tab === 'content' && (range ? <EventContent events={events} /> : <p className="text-sm text-muted-foreground">Select an annotation or set A and E to see its terminal content.</p>)}
            {tab === 'history' && <HistoryList base={editor.base} revision={editor.revision} />}
          </div>
        </aside>
      </div>

      <Transport playback={playback} durationMs={durationMs} rangeA={rangeA} rangeB={rangeB} readOnly={readOnly} seeking={seeking} actions={transport} />
      <Timeline events={recording?.events ?? NO_EVENTS} windows={windows} durationMs={durationMs} timeMs={timeMs} isPlaying={playback.isPlaying} layers={shownLayers} annotations={shownAnnotations} activeLayerId={layerId} selectedId={selectedId}
        rangeA={rangeA} rangeB={rangeB} readOnly={readOnly} onSeek={seek} onSelect={select}
        onRange={(startMs, endMs) => { setSelectedId(null); setRangeA(startMs); setRangeB(endMs); }}
        onActivateLayer={setLayerId}
        onResize={(annotation, startMs, endMs) => void actions.updateAnnotation(annotation, { startMs, endMs })}
        onAddLayer={() => void actions.createLayer(`Timeline ${layers.length + 1}`).then((layer) => { if (layer) setLayerId(layer.id); })}
        onRenameLayer={(layer, title) => void actions.updateLayer(layer.id, { title })}
        onMoveLayer={(layer, position) => void actions.updateLayer(layer.id, { position })}
        onDeleteLayer={(layer) => void actions.deleteLayer(layer.id)} />
      <ProvenanceLegend />

      {dialog === 'analysis' && (
        <AnalysisDialog sessionId={session.id} title={session.title} onClose={() => setDialog(null)}
          onStarted={(job) => { setDialog(null); if (job) jobs.addJob(job); else void editor.reload(); }} />
      )}
      {dialog === 'shortcuts' && <ShortcutsDialog readOnly={readOnly} onClose={() => setDialog(null)} />}
      {dialog === 'share' && <ShareDialog sessionId={session.id} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && (
        <Modal title="Delete this session" onClose={() => setDialog(null)}>
          <div className="space-y-3 text-sm">
            <p>Delete &ldquo;{session.title}&rdquo;, its recording and every annotation, for everyone it is shared with? This cannot be undone.</p>
            {deleteError && <p role="alert" className="text-destructive">{deleteError}</p>}
            <button type="button" onClick={() => void deleteSession()} className="rounded-lg bg-destructive px-4 py-2 text-white">Delete</button>
          </div>
        </Modal>
      )}
    </main>
  );
}

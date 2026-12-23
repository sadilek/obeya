// Obeya's configuration, in a dialog over the page with its sections listed on the left: the
// canvases it serves and their repositories, edited and saved together (Obeya then starts again
// with them), and the settings saved on their own (models, voice, demos, language). The server's
// own settings come from its command line and show read-only.

import { type CSSProperties, Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ENTRY_SETTING } from '../core/entries';
import { type DemoSettings, type DemoSettingsView, ENTRY_KINDS, type DemoSpaceView, type DemoVoiceCheck, type Language, type NarrationLanguage, type PageTags, type SetupCheck, type Theme, THEMES, type VoiceKind, type VoiceSetupView } from '../core/types';
import { AGENT_ROLES, type AgentRole, HARNESSES, unsandboxed } from '../core/agents';
import { blocksSaving, type CanvasConfig, type CanvasDeletion, type ConfigChecked, type ConfigProblem, type ConfigView, changedFiles, commandLines, type DemoSite, type PersonalSiteView, type SiteSetupJob, type TagProposalJob, type HostConfig, type RepoConfig, type RepoSettings, type RepoTrust, type RepoValues, type ResolvedCanvas, type SettingsShared, type SettingValue, layerSettings, SHARED_FIELDS, NESTED_SETTINGS, type NestedSetting, isNested, START_FAILED } from '../core/config';
import { diffLength } from '../core/diff';
import { parseTagLines, tagLines } from '../core/page-tags';
import { knownLanguage, LANGUAGES } from '../core/locale';
import { AccessSection } from './access';
import { HarnessUpdate, ModelMenu, ModelPicker, onModelLabel, usePendingModels } from './agentPick';
import { api, ApiError, reload, type SiteHow, failText } from './api';
import { useAct, useLoaded, usePoll } from './act';
import { afterSave, type FilledClones, keepConfigDraft, keptConfigDraft, leave, type LeaveChoice, reconciled, restartsAgents, withClones, withoutDeleted } from './configDraft';
import { keep } from './keep';
import { plain } from './markdown';
import { FolderPick } from './folderPick';
import { ConverseCloudDetail, demoState, GitSetup, lastLine, platformName, RecognitionDetail, SetupList, useFolderWithoutGit, voiceState } from './setup';
import { useFitHeight } from './fitHeight';
import { TextDiff } from './textDiff';
import { useCopy } from './copy';
import { fileSize, snoozeWhen, t } from './strings';
import { applyTheme } from './theme';
import { WishLink } from './wish';
import { canvasPath } from './address';
import { flag, read, session, setFlag, take, takeJson, write, writeJson } from './stored';

declare global {
  interface Window {
    /**
     * In the app's window (app/src/main.rs); `built`: installed from a checkout, the commit it was built
     * from; `handedOver`: its shell started again, and the page before handed over what a reload keeps.
     */
    obeyaApp?: { version: string; platform: string; built?: string | null; handedOver?: boolean };
    /** Called by the app before its shell starts again while the server runs on (`handOver`). */
    obeyaHandOver?: (token: string) => Promise<void>;
  }
}

type Checked = Pick<ConfigChecked, 'resolved' | 'problems'>;

/** Hands the Coordinator a request; to the one of `canvas` where given, else to this page's. */
type Ask = (text: string, canvas?: string) => void;

/** The dialog's sections, in the order its list shows them. */
type Section = 'canvases' | 'agents' | 'voice' | 'demos' | 'devices' | 'general';
const SECTIONS: Section[] = ['canvases', 'agents', 'voice', 'demos', 'devices', 'general'];
// the section shown, per tab: a new language reloads the page (as a save that restarts Obeya does), and the dialog comes back at it
const SECTION_KEY = 'obeya-config-section';

// the canvas shown in Canvases, per tab, by its place in the list
const CANVAS_KEY = 'obeya-config-canvas';

// set while the page goes to another canvas because the one it showed was deleted from the dialog: the dialog opens again there
const REOPEN_KEY = 'obeya-config-reopen';

/** The name of the page's own canvas the dialog deleted, as the dialog says once it opens again on the page it went to; read once per page load. */
let deletedHere: string | null | undefined;

/** Whether the dialog was open when the page's own canvas was deleted from it: it opens again once the page shows another. */
export const reopensConfig = () => {
  if (deletedHere === undefined) deletedHere = take(session, REOPEN_KEY);
  return deletedHere !== null;
};

/** Opens the dialog at the canvases next time, at the one the page shows, as from the note on a plan directory. */
export const showCanvasesSection = () => {
  write(session, SECTION_KEY, 'canvases');
  write(session, CANVAS_KEY, null);
};

/** The canvas this tab showed last in the dialog, if any. */
const keptCanvas = () => {
  const n = Number(read(session, CANVAS_KEY) ?? NaN);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/** Opens the dialog at the demos next time, as from the hint on a card to set up a personal demo site. */
export const showDemosSection = () => {
  write(session, SECTION_KEY, 'demos');
  setFlag(session, PERSONAL_SHOW_KEY, true);
};
/** The personal demo site is to be scrolled to once the dialog shows it. */
const PERSONAL_SHOW_KEY = 'obeya-config-personal';

/** Opens the dialog at "Other devices" next time, as from "Connect a phone". */
export const showDevicesSection = () => write(session, SECTION_KEY, 'devices');

/** Opens the dialog at "Voice input" next time, where the conversation mode lacks what that sets up. */
export const showVoiceSection = () => write(session, SECTION_KEY, 'voice');

/** The section this tab showed last, if any. */
const keptSection = () => {
  const s = read(session, SECTION_KEY) as Section | null;
  return s && SECTIONS.includes(s) ? s : null;
};

/** A repository's clone count (or its slots, or one of its settings, folded open) to show and focus when the dialog opens. */
export interface ConfigFocus {
  canvas: string;
  repo: string;
  field: 'clones' | 'slots' | 'settings';
  /** With `settings`: the setting to show. */
  setting?: string;
}
const FOCUS_KEY = 'obeya-config-focus';

/** Opens the dialog next time at a repository's clone count or slots, as from a card waiting for a free clone or slot. */
export const showRepoClones = (f: ConfigFocus) => {
  showCanvasesSection();
  writeJson(session, FOCUS_KEY, f);
};

/** The canvases' draft as written down, with the id each canvas had when loaded. */
type KeptCanvases = { draft: CanvasConfig[]; origin: (string | null)[] };
const ofKept = (k: KeptCanvases) => k.draft;

/**
 * A canvas of the draft: its configuration, the id it had when loaded (renaming a running canvas
 * keeps it, and its cards), and a key that goes with it when it moves or one above it goes, and
 * what is open in it with it.
 */
interface Row {
  key: number;
  origin: string | null;
  canvas: CanvasConfig;
}
let rowKeys = 0;
const rowsOf = (canvases: CanvasConfig[], origin: (string | null)[] = []): Row[] => canvases.map((canvas, i) => ({ key: rowKeys++, origin: origin[i] ?? null, canvas }));

/**
 * The rows with the ids of their canvases once the check of the configuration as `loaded` resolved
 * them: a canvas without one yet gets the id of the loaded canvas with its repositories, and one
 * the owner renamed meanwhile keeps it, as a rename does once the id is known; one they added has none.
 */
function pinned(rows: Row[], loaded: CanvasConfig[], resolved: Checked['resolved']): Row[] {
  // a saved canvas a row has already is no other row's
  const taken = new Set<number>(resolved.flatMap((r, j) => (r && rows.some((x) => x.origin === r.id) ? [j] : [])));
  return rows.map((r) => {
    if (r.origin) return r;
    const c = r.canvas;
    const j = loaded.findIndex((l, k) => !taken.has(k) && JSON.stringify(l.repos) === JSON.stringify(c.repos));
    if (j < 0) return r;
    taken.add(j);
    const id = resolved[j]?.id ?? null;
    // a saved one renamed keeps its id, running or not: Save removes no saved canvas
    return { ...r, origin: id, canvas: id && !c.id && c.name !== loaded[j]!.name ? { ...c, id } : c };
  });
}

/** `list` with its entry at `from` moved to `to`. */
const moved = <T,>(list: T[], from: number, to: number): T[] => {
  const out = [...list];
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
};

/** The check of `n` canvases with the one at `from` moved to `to`, as the draft's: its ids and problems stay with it until the draft is checked again. */
function checkedMoved(c: Checked, n: number, from: number, to: number): Checked {
  const order = moved([...Array(n).keys()], from, to);
  return {
    resolved: order.map((i) => c.resolved[i] ?? null),
    problems: c.problems.map((p) => (p.canvas === undefined ? p : { ...p, canvas: order.indexOf(p.canvas) })),
  };
}

/** A draft of the dialog saved with a button of its own, as the dialog that asks before closing reaches it. */
interface DraftHandle {
  changed: boolean;
  /** Saves it; says whether it was saved. */
  save: () => Promise<boolean>;
  discard: () => void;
}

export function ConfigDialog({ on, page, onClose, onSetup, onAsk, onTalk, onProblems, onConnect, revs, closeRef }: {
  on: boolean;
  /** The canvas the page shows: the one Canvases shows first. */
  page?: string;
  onClose: () => void;
  onSetup: () => void;
  onAsk: Ask;
  onTalk: () => void;
  onProblems: (n: number) => void;
  onConnect: () => void;
  revs: string;
  /** Set to what closing the dialog does from outside it (Esc): it asks first where a draft is not saved. */
  closeRef?: { current: () => void };
}) {
  const [view, setView] = useState<ConfigView | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  // the canvases of the rows: the same list until one of them changes (not with an id pinned), so the draft is checked once per change
  const drafted = useRef<CanvasConfig[]>([]);
  if (rows.length !== drafted.current.length || rows.some((r, i) => r.canvas !== drafted.current[i])) drafted.current = rows.map((r) => r.canvas);
  const draft = drafted.current;
  const [checked, setChecked] = useState<Checked | null>(null);
  // the check of the configuration as saved: it reads every repository, so it comes after the configuration
  const [saved, setSaved] = useState<Checked | null>(null);
  const { status, setStatus, busy, act } = useAct();
  const [json, setJson] = useState(false);
  const [section, setSectionState] = useState<Section>(() => keptSection() ?? 'canvases');
  const setSection = (s: Section) => {
    write(session, SECTION_KEY, s);
    setSectionState(s);
  };
  // a repository added here whose settings say clones gets as many as the first canvas's, once it is checked, until existing ones are listed
  const filled = useRef<FilledClones>(new Map());
  // the canvases as loaded while their ids are unknown yet: those come with the check of the saved configuration
  const unpinned = useRef<CanvasConfig[] | null>(null);
  // a draft loaded anew (reset, read again) has rows of its own: a canvas of the one before is not one of this one
  const load = (v: ConfigView, c: Checked | null) => {
    filled.current.clear();
    setRows(rowsOf(v.canvases, c?.resolved.map((r) => r?.id ?? null)));
    unpinned.current = c ? null : v.canvases;
  };
  const savedSeq = useRef(0);
  const checkSaved = () => {
    const n = ++savedSeq.current;
    api.configCheck().then((c) => {
      if (n !== savedSeq.current) return;
      setSaved(c);
      onProblems(c.problems.length);
      unpinned.current = null;
      const ids = c.resolved.map((r) => r?.id ?? null);
      // rows without an id yet (loaded before the check, or saved new just now) take the saved canvas's with their
      // repositories; the draft then follows canvases deleted meanwhile (another tab, the Coordinator), and Save removes none
      setRows((rows) => {
        const pins = pinned(rows, c.canvases, c.resolved);
        return reconciled(pins, c.canvases, ids, (canvas, origin) => ({ key: rowKeys++, origin, canvas })) ?? pins;
      });
      // what is saved is what was checked: Discard goes back to it, by the ids it resolved to
      setView((v) => (v && JSON.stringify(v.canvases) !== JSON.stringify(c.canvases) ? { ...v, canvases: c.canvases } : v));
    }, console.error);
  };

  // the field to show once the canvases are there; a new object each time, so a second jump to the same one still scrolls
  const [focus, setFocus] = useState<ConfigFocus | null>(null);

  // the canvas Canvases shows, by its place in the draft; until one is chosen, the field to show's or the page's, once their ids are known
  const [pick, setPickState] = useState<number | null>(keptCanvas);
  const setPick = (i: number | null) => {
    write(session, CANVAS_KEY, i === null ? null : String(i));
    setPickState(i);
  };
  const idAt = (i: number) => rows[i]?.origin ?? checked?.resolved[i]?.id ?? null;
  const wanted = useRef<string | null>(null);
  useEffect(() => {
    const id = wanted.current;
    if (!id) return;
    const i = draft.findIndex((_, j) => idAt(j) === id);
    if (i < 0) return;
    wanted.current = null;
    setPick(i);
  }, [rows, checked, view]);
  const shown = Math.min(pick ?? 0, Math.max(0, draft.length - 1));

  const changed = !!view && JSON.stringify(draft) !== JSON.stringify(view.canvases);
  const changedRef = useRef(changed);
  changedRef.current = changed;
  // a draft not saved yet is written down as it changes: a reload (Obeya's restart) brings it back
  useEffect(() => {
    if (view) keepConfigDraft<KeptCanvases>(sessionStorage, 'canvases', { draft, origin: rows.map((r) => r.origin) }, view.canvases, ofKept);
  }, [rows, view]);
  // read afresh whenever the dialog opens: the Coordinator or the file may have changed it; a draft not saved yet stays, after a reload too
  useEffect(() => {
    if (!on) return;
    sharedDone.clear();
    const s = keptSection();
    if (s) setSectionState(s);
    const fo = takeJson<ConfigFocus>(session, FOCUS_KEY);
    setFocus(fo);
    // the canvas with the field to show, else the one this tab showed last, else the page's
    const kept = keptCanvas();
    wanted.current = fo?.canvas ?? (kept === null ? (page ?? null) : null);
    setPickState(fo ? null : kept);
    setSaved(null);
    api.config().then((v) => {
      setView(v);
      const kept = !changedRef.current && keptConfigDraft<KeptCanvases>(sessionStorage, 'canvases', v.canvases, ofKept);
      if (kept) {
        setRows(rowsOf(kept.draft, kept.origin));
        unpinned.current = v.canvases;
      } else if (!changedRef.current) load(v, null);
      setStatus(v.restarting ? t.config.saved : deletedHere ? t.config.deletion.deleted(deletedHere) : '');
      deletedHere = null;
      checkSaved();
    }, console.error);
  }, [on]);

  // what the problems are read from changed while the dialog is open (a repository did not start, say): the saved configuration is checked again
  const revsSeen = useRef(revs);
  useEffect(() => {
    if (revsSeen.current === revs) return;
    revsSeen.current = revs;
    if (on && view) checkSaved();
  }, [revs]);

  const take = (c: Checked, checkedDraft: CanvasConfig[]) => {
    setChecked(c);
    const next = view && withClones(checkedDraft, view.canvases, c.resolved, filled.current);
    if (next) setRows((rows) => rows.map((r, i) => ({ ...r, canvas: next[i] ?? r.canvas })));
  };

  // the draft is checked as it is edited: paths, settings, ids; as saved, it has the check of the saved configuration
  const seq = useRef(0);
  useEffect(() => {
    if (!changed) setChecked(saved);
  }, [changed, saved]);
  useEffect(() => {
    if (!view || !changed) return void ++seq.current;
    const n = ++seq.current;
    const h = setTimeout(() => api.checkConfig(draft).then((c) => n === seq.current && take(c, draft), console.error), 300);
    return () => clearTimeout(h);
  }, [draft, view]);

  const problems = checked?.problems ?? [];
  const c = t.config;
  // a path that became a repository here (git set up in its folder): its problem goes
  const recheck = () => {
    const n = ++seq.current;
    api.checkConfig(draft).then((v) => n === seq.current && take(v, draft), console.error);
  };
  // problems of no one canvas (none at all, the file broken): counted at the heading over them
  const overall = problems.filter((p) => p.canvas === undefined);
  // a canvas differs from the saved one with its id, or from the one at its place while ids are unknown; one added always
  const canvasChanged = (i: number) => {
    if (!view || !changed) return false;
    const id = rows[i]!.origin;
    const j = id && saved ? saved.resolved.findIndex((r) => r?.id === id) : i;
    return j !== i || JSON.stringify(draft[i]) !== JSON.stringify(view.canvases[j]);
  };
  const canvasName = (x: CanvasConfig, i: number) => x.name?.trim() || checked?.resolved[i]?.name || c.canvas(i + 1);
  const showCanvas = (i: number) => {
    wanted.current = null;
    setFocus(null);
    setSection('canvases');
    setPick(i);
  };
  const addCanvas = () => {
    setRows([...rows, ...rowsOf([{ repos: [{ path: '' }] }])]);
    showCanvas(rows.length);
  };
  const setCanvas = (i: number, x: CanvasConfig | null) => {
    if (x) return setRows(rows.map((r, j) => (j === i ? { ...r, canvas: x } : r)));
    setRows(rows.filter((_, j) => j !== i));
    // the next one takes its place; after the last, the one before it
    setPick(Math.max(0, Math.min(i, rows.length - 2)));
  };
  // deletes a saved canvas at once, on its own: the draft's other changes stay, waiting for Save
  // while a canvas is being deleted, Save waits: the draft still holds it until the delete is through
  const [deleting, setDeleting] = useState(false);
  const deleteCanvas = async (i: number) => {
    const id = rows[i]?.origin;
    if (!id) return;
    const name = canvasName(rows[i]!.canvas, i);
    // the page shows it: it goes to the first canvas, and the dialog comes back there with the draft
    if (page === id) write(session, REOPEN_KEY, name);
    setDeleting(true);
    try {
      await api.deleteCanvas(id);
    } catch (e) {
      // refused: the page stays (a request cut off as the page goes to the first canvas is no refusal)
      if (e instanceof ApiError) write(session, REOPEN_KEY, null);
      throw e;
    } finally {
      setDeleting(false);
    }
    const v = await api.config();
    savedSeq.current++;
    setView(v);
    setRows((rows) => withoutDeleted(rows, id));
    setPick(Math.max(0, Math.min(i, rows.length - 2)));
    setSaved(null);
    checkSaved();
    setStatus(c.deletion.deleted(name));
  };
  const saveCanvases = async () => {
    let applies = false;
    // the rows as saved, by their keys: one moved meanwhile still gets the id of its own canvas
    const keys = rows.map((r) => r.key);
    const ok = await act(async () => {
      const { restarting, applied } = await api.saveConfig(draft);
      // what is saved now is the draft as last checked; settings applied at once change what the
      // repositories amount to (where "For everyone" goes, say), so it is read and checked again
      const fresh = applied ? await api.config() : null;
      // the ids the saved list resolves to, in the order it was saved: what pins a canvas saved new
      const after = await api.configCheck().catch(() => null);
      savedSeq.current++;
      setSaved(checked);
      // the draft is what was saved, as saving tidied it; a canvas new in it takes the id it was saved under, by its place in the list: never by its
      // text, which saving may have tidied (a path's spaces trimmed, say), so it never shows twice
      const pins = after;
      if (pins && pins.resolved.length === keys.length)
        setRows((rows) =>
          rows.map((r) => {
            const i = keys.indexOf(r.key);
            if (i < 0) return r;
            // what was edited while it saved stays as it is
            const canvas = r.canvas === draft[i] ? afterSave(r.canvas, pins.canvases[i]) : r.canvas;
            return { ...r, canvas, origin: r.origin ?? pins.resolved[i]?.id ?? null };
          }),
        );
      setView({ ...(fresh ?? view!), canvases: pins?.canvases ?? draft, restarting });
      checkSaved();
      setStatus(restarting ? c.saved : applied ? (restartsAgents(view!.canvases, draft) ? c.savedRestarts : c.savedApplied) : c.savedOnly);
      applies = !restarting;
    });
    return { ok, applies };
  };
  // the demo settings' draft, saved with a button of its own
  const demoDraft = useRef<DraftHandle | null>(null);
  // what is not saved, named for the dialog that asks before closing: the canvases changed, else their order; the demo settings
  const unsaved = () => {
    if (!view) return [];
    // by the saved canvas with its id, wherever it stands now: a move alone changes the order, not the canvas
    const at = (i: number) => {
      const id = rows[i]!.origin;
      return id && saved ? saved.resolved.findIndex((r) => r?.id === id) : i;
    };
    const names = changed ? rows.flatMap((r, i) => (at(i) < 0 || JSON.stringify(draft[i]) !== JSON.stringify(view.canvases[at(i)]) ? [canvasName(r.canvas, i)] : [])) : [];
    const moved = changed && rows.some((_, i) => at(i) >= 0 && at(i) !== i);
    const what = [...names, ...(moved ? [c.leave.order] : [])];
    return [...(changed ? (what.length ? what : [c.leave.canvases]) : []), ...(demoDraft.current?.changed ? [c.leave.demos] : [])];
  };
  const [leaving, setLeaving] = useState(false);
  // ×, Esc and a press on the margin close the dialog, asking first where something is not saved; Esc while it asks stays
  const requestClose = () => {
    if (leaving) return choosing ? undefined : setLeaving(false);
    if (unsaved().length) return setLeaving(true);
    onClose();
  };
  if (closeRef) closeRef.current = requestClose;
  // while the choice is carried out (Save saving the canvases or the demo settings), the dialog's buttons wait
  const [choosing, setChoosing] = useState(false);
  const choose = async (choice: LeaveChoice) => {
    if (choosing) return false;
    setChoosing(true);
    const closed = await leave(choice, {
      save: async () => {
        if (changed) {
          // problems keep the draft from being saved: the dialog stays, showing them
          const bad = problems.find(blocksSaving);
          if (bad) {
            if (bad.canvas !== undefined) showCanvas(bad.canvas);
            else setSection('canvases');
            return false;
          }
          if (!(await saveCanvases()).ok) return (setSection('canvases'), false);
        }
        if (demoDraft.current?.changed && !(await demoDraft.current.save())) return (setSection('demos'), false);
        return true;
      },
      discard: () => {
        if (view) load(view, saved);
        demoDraft.current?.discard();
      },
      close: onClose,
    }).finally(() => setChoosing(false));
    setLeaving(false);
    return closed;
  };
  const moveCanvas = (from: number, to: number) => {
    setRows(moved(rows, from, to));
    if (checked) setChecked(checkedMoved(checked, rows.length, from, to));
    if (shown === from) setPick(to);
  };
  return (
    // a press on the dim around the dialog closes it; a press that starts inside does not
    <div id="config" className={on ? 'on' : undefined} onPointerDown={(e) => e.target === e.currentTarget && requestClose()}>
      <div className="cfg-box" role="dialog" aria-modal="true" aria-label={c.title}>
        <nav className="cfg-nav">
          <div className="p-kind">{c.kind}</div>
          <h2>{c.title}</h2>
          <div className="cfg-ask">
            <p className="hint">{c.coordinator}</p>
            <button className="btn small" onClick={onTalk}>
              {c.askObeya}
            </button>
          </div>
          <ul>
            {SECTIONS.map((s) =>
              s === 'canvases' ? (
                <li key={s} className="cfg-nav-group">
                  {/* a heading over the canvases, each of them a section of its own */}
                  <span className="cfg-nav-title">
                    {c.sections.canvases}
                    {changed && !draft.some((_, i) => canvasChanged(i)) && <span className="cfg-dot" title={c.unsaved} />}
                    {overall.length > 0 && (
                      <span className="n err" title={c.problemCount(overall.length)}>
                        {overall.length}
                      </span>
                    )}
                  </span>
                  <ul>
                    {rows.map((r, i) => {
                      const on = section === 'canvases' && i === shown;
                      const n = problems.filter((p) => p.canvas === i).length;
                      return (
                        <li key={r.key}>
                          <button className={on ? 'on' : undefined} aria-current={on || undefined} onClick={() => showCanvas(i)}>
                            <span className="cfg-nav-name">{canvasName(r.canvas, i)}</span>
                            {canvasChanged(i) && <span className="cfg-dot" title={c.unsaved} />}
                            {n > 0 && (
                              <span className="n err" title={c.problemCount(n)}>
                                {n}
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                    {view && (
                      <li>
                        <button className="cfg-nav-add" onClick={addCanvas}>
                          {c.addCanvas}
                        </button>
                      </li>
                    )}
                  </ul>
                </li>
              ) : (
                <li key={s}>
                  <button className={s === section ? 'on' : undefined} aria-current={s === section || undefined} onClick={() => setSection(s)}>
                    {c.sections[s]}
                  </button>
                </li>
              ),
            )}
          </ul>
          <div className="cfg-nav-foot">
            <button className="btn small" onClick={onSetup}>
              {t.setup.check}
            </button>
            <WishLink onOpen={onClose} />
          </div>
        </nav>
        {/* on the box, not in the scrolling column, so it stays in view however far that scrolls */}
        <button className="cfg-close" title={t.close} onClick={requestClose}>
          ✕
        </button>
        <div className="cfg-main">
          <section className="cfg-sec" hidden={section !== 'canvases'}>
            {!view ? (
              <>
                <Head title={c.sections.canvases} />
                <p className="hint">{c.loading}</p>
              </>
            ) : (
              <Canvases
                view={view}
                rows={rows}
                n={shown}
                checked={checked}
                changed={changed}
                busy={busy || deleting}
                focus={focus}
                onAsk={onAsk}
                onRecheck={recheck}
                onCanvas={setCanvas}
                onMove={moveCanvas}
                onDelete={deleteCanvas}
                onSave={async () => (await saveCanvases()).applies}
                onReset={() => load(view, saved)}
                onReload={async () => {
                  const v = await api.config();
                  setView(v);
                  load(v, null);
                  checkSaved();
                }}
                status={status}
                json={json}
                onJson={() => setJson(!json)}
              />
            )}
          </section>
          <section className="cfg-sec" hidden={section !== 'agents'}>
            <AgentsBlock on={on} />
            <OutsideSkillBlock on={on} />
            <ToggleSetting on={on} load={api.usageMeter} save={api.saveUsageMeter} text={t.usage.setting} />
            <ToggleSetting on={on} load={api.costs} save={api.saveCosts} text={t.costs.setting} />
          </section>
          <section className="cfg-sec" hidden={section !== 'voice'}>
            <VoiceBlock on={on} />
          </section>
          <section className="cfg-sec" hidden={section !== 'demos'}>
            <DemoBlock on={on} handle={demoDraft} />
            <PersonalSiteBlock on={on && section === 'demos'} />
          </section>
          <section className="cfg-sec" hidden={section !== 'devices'}>
            <AccessSection on={on && section === 'devices'} onConnect={onConnect} />
          </section>
          <section className="cfg-sec" hidden={section !== 'general'}>
            <Head title={c.sections.general} />
            <LanguageBlock on={on} />
            <ThemeBlock on={on} />
            {view && <ServerBlock server={view.server} />}
          </section>
        </div>
      </div>
      {on && leaving && <LeaveDialog what={unsaved()} busy={busy || choosing} onChoose={(choice) => void choose(choice)} />}
    </div>
  );
}

/** Asks before Configuration closes with changes not saved: what they are, and Stay, Discard changes or Save. */
function LeaveDialog({ what, busy, onChoose }: { what: string[]; busy: boolean; onChoose: (choice: LeaveChoice) => void }) {
  const l = t.config.leave;
  const id = useId();
  return (
    <div className="cfg-leave" onPointerDown={(e) => e.target === e.currentTarget && onChoose('stay')}>
      <div className="cfg-leave-box" role="alertdialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={`${id}-d`}>
        <h3 id={`${id}-t`}>{l.title}</h3>
        <p id={`${id}-d`}>{l.text(what.join(', '))}</p>
        <div className="cfg-leave-actions">
          <button className="btn" disabled={busy} onClick={() => onChoose('discard')}>
            {l.discard}
          </button>
          <span className="cfg-leave-gap" />
          <button className="btn" disabled={busy} onClick={() => onChoose('stay')}>
            {l.stay}
          </button>
          <button className="btn primary" disabled={busy} autoFocus onClick={() => onChoose('save')}>
            {l.save}
          </button>
        </div>
      </div>
    </div>
  );
}

/** A section's title, what it is about, and the file it is saved in behind an info icon at the title; `sub` for a part of a section. */
export function Head({ title, hint, file, sub }: { title: string; hint?: ReactNode; file?: string; sub?: boolean }) {
  const heading = (
    <>
      {title}
      {file && <FileInfo file={file} />}
    </>
  );
  return (
    <header className={['cfg-head', sub && 'sub', file && 'cfg-has-info'].filter(Boolean).join(' ')}>
      {sub ? <h4>{heading}</h4> : <h3>{heading}</h3>}
      {hint && <p className="hint">{hint}</p>}
    </header>
  );
}

/** The file a section is saved in, behind an info icon at its title: there for whoever looks for it, without the same path under every heading. */
const FileInfo = ({ file }: { file: string }) => (
  <Info
    head
    text={
      <>
        {t.config.fromFile}
        <br />
        <code>{file}</code>
      </>
    }
  />
);

/** One setting: what it is on the left (an info icon there shows while the pointer is on the row), the control with what to know about it on the right. */
export function Field({ label, hint, className, children }: { label: ReactNode; hint?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div className={className ? `cfg-field cfg-has-info ${className}` : 'cfg-field cfg-has-info'}>
      <div className="cfg-label">{label}</div>
      <div className="cfg-control">
        {children}
        {hint && <p className="hint">{hint}</p>}
      </div>
    </div>
  );
}

/** A choice of a few options as one row of buttons, the chosen one lit. */
export function Seg<T>({ label, options, value, name, onChange, disabled }: { label: string; options: readonly T[]; /** None of them: a value not chosen yet. */ value: NoInfer<T> | null; name: (x: T) => ReactNode; onChange: (x: T) => void; disabled?: boolean }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((x) => (
        <button key={String(x)} type="button" role="radio" aria-checked={value === x} className={value === x ? 'on' : undefined} disabled={disabled} onClick={() => onChange(x)}>
          {name(x)}
        </button>
      ))}
    </div>
  );
}

/**
 * What to know about a field, behind a small icon: the icon shows while the pointer is on the field or its
 * label (the nearest `.cfg-has-info` around it) or the field has the focus, so the page stays calm; the text
 * shows on the icon at once, kept inside the window.
 */
function Info({ text, head }: { text: ReactNode; head?: boolean }) {
  const id = useId();
  const icon = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<CSSProperties | null>(null);
  const show = () => {
    const r = icon.current!.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left - 12, innerWidth - TIP_WIDTH - 8));
    // below the icon, or above it in the lower part of the window
    setAt(r.bottom > innerHeight * 0.65 ? { left, bottom: innerHeight - r.top + 6 } : { left, top: r.bottom + 6 });
  };
  useEffect(() => {
    if (!at) return;
    const hide = () => setAt(null);
    addEventListener('scroll', hide, true);
    return () => removeEventListener('scroll', hide, true);
  }, [at]);
  return (
    <>
      <button
        type="button"
        ref={icon}
        className={['cfg-info', head && 'head', at && 'on'].filter(Boolean).join(' ')}
        aria-label={t.config.info}
        aria-describedby={id}
        onPointerEnter={show}
        onPointerLeave={() => setAt(null)}
        onFocus={show}
        onBlur={() => setAt(null)}
        onClick={(e) => (e.preventDefault(), show())}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="8" cy="5" r=".95" fill="currentColor" />
          <path d="M8 7.3v4.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      <span id={id} className={head ? 'cfg-tip fit' : 'cfg-tip'} role="tooltip" hidden={!at} style={at ?? undefined}>
        {text}
      </span>
    </>
  );
}

const TIP_WIDTH = 340;

interface CanvasesProps {
  view: ConfigView;
  rows: Row[];
  /** The canvas shown, by its place in the draft. */
  n: number;
  checked: Checked | null;
  changed: boolean;
  busy: boolean;
  focus: ConfigFocus | null;
  onAsk: Ask;
  onRecheck: () => void;
  /** Changes the canvas at `i`, or removes it (`null`). */
  onCanvas: (i: number, c: CanvasConfig | null) => void;
  /** Moves the canvas at `from` to `to`: the order every list of canvases shows (the switcher, the phone). */
  onMove: (from: number, to: number) => void;
  /** Deletes the saved canvas at `i` at once, apart from the draft. */
  onDelete: (i: number) => Promise<void>;
  /** Saves the draft; says whether it was saved and applies without a restart. */
  onSave: () => Promise<boolean>;
  onReset: () => void;
  /** Reads the saved configuration again: the server changed it (settings taken over for everyone). */
  onReload: () => Promise<void>;
  status: string;
  json: boolean;
  onJson: () => void;
}

/** One canvas of the configuration with its repositories; all canvases are saved together, with the bar at the bottom. */
function Canvases({ view, rows, n, checked, changed, busy, focus, onAsk, onRecheck, onCanvas, onMove, onDelete, onSave, onReset, onReload, status, json, onJson }: CanvasesProps) {
  const c = t.config;
  const problems = checked?.problems ?? [];
  // "For everyone" takes over what is saved: with changes in the dialog it saves them first, where that applies without a restart
  const prepare = changed && view.source === 'file' && !view.restarting && !problems.some(blocksSaving) ? onSave : undefined;
  // from the command line, saving creates the file: that is worth saying out loud
  const file = view.source === 'file' ? { file: view.file } : { notice: c.fromArgs(view.file) };
  const row = rows[n];
  const pin = row?.origin;
  return (
    <>
      {row ? (
        <CanvasBlock
          key={row.key}
          n={n}
          {...(rows.length > 1 ? { onMove: (earlier: boolean) => onMove(n, earlier ? n - 1 : n + 1), last: n === rows.length - 1 } : {})}
          canvas={row.canvas}
          {...file}
          checking={!checked}
          resolved={checked?.resolved[n] ?? null}
          running={view.running}
          pin={pin ?? undefined}
          saved={!changed}
          problems={problems.filter((p) => p.canvas === n)}
          focus={focus}
          ask={changed ? undefined : onAsk}
          onRecheck={onRecheck}
          onReload={onReload}
          {...(prepare ? { prepare } : {})}
          onChange={(y) => onCanvas(n, y)}
          {...(pin ? { deletes: pin, onDelete: () => onDelete(n), othersChanged: changed } : {})}
        />
      ) : (
        <Head title={c.sections.canvases} {...(file.file ? { file: file.file } : { hint: file.notice })} />
      )}
      {problems
        .filter((p) => p.canvas === undefined)
        .map((p, k) => (
          <Problem key={k} problem={p} where="" ask={changed ? undefined : onAsk} />
        ))}
      {json && <pre className="c-json">{JSON.stringify(rows.map((r) => r.canvas), null, 2)}</pre>}
      <div className="cfg-actions">
        <button className="btn primary" disabled={!changed || busy || problems.some(blocksSaving)} onClick={() => void onSave()}>
          {/* a configuration from the file applies while Obeya runs; one from the command line becomes the file with a restart */}
          {view.server.restarts && (view.source === 'args' || view.restarting) ? c.save : c.saveOnly}
        </button>
        {changed && (
          <button className="btn" disabled={busy} onClick={onReset}>
            {c.reset}
          </button>
        )}
        {status ? <span className="hint c-status">{status}</span> : changed && rows.length > 1 && <span className="hint c-status">{c.savesAll}</span>}
        <button className={json ? 'btn small cfg-json on' : 'btn small cfg-json'} onClick={onJson}>
          {c.json}
        </button>
      </div>
    </>
  );
}

/** The server's own settings, from its command line: shown, not changed here. */
function ServerBlock({ server }: { server: ConfigView['server'] }) {
  const c = t.config;
  return (
    <>
      <Head sub title={c.server} />
      <Field label={c.version}>
        {server.version}
        {server.commit && <> · {c.checkout(server.commit.slice(0, 7))}</>}
      </Field>
      <Field label={c.port}>{server.port}</Field>
      <Field label={c.dataDir}>
        <code>{server.home}</code>
      </Field>
      <Field label={c.permissionMode}>
        <code>{server.permissionMode}</code>
      </Field>
      <Field label={c.restarts}>{!server.restarts ? c.no : server.commit ? c.yes : c.noCheckout}</Field>
      {/* from a checkout, in a browser: how to have the app instead (scripts/app.ts) */}
      {server.commit && !window.obeyaApp && (
        <Field label={c.asApp} hint={c.asAppHint}>
          <code>bun run app install</code>
        </Field>
      )}
      {window.obeyaApp?.built && (
        <Field label={c.app} hint={c.appBuiltHint}>
          {c.checkout(window.obeyaApp.built.slice(0, 7))}
        </Field>
      )}
      {/* in the app's window (app/src/main.rs), which opens a new window in the default browser */}
      {window.obeyaApp && (
        <button className="btn small" title={c.openInBrowserHint} onClick={() => window.open(location.href, '_blank')}>
          {c.openInBrowser}
        </button>
      )}
    </>
  );
}

/** Voices grouped as the settings sheet offers them; `say` only on a Mac. */
const VOICE_GROUPS: { group: 'local' | 'service' | 'own'; voices: VoiceKind[] }[] = [
  { group: 'local', voices: ['kokoro', 'piper', 'qwen3', 'say'] },
  { group: 'service', voices: ['gemini', 'openai', 'elevenlabs', 'azure'] },
  { group: 'own', voices: ['command', 'http'] },
];
/** The fields each voice reads, in the order the sheet shows them. */
const VOICE_FIELDS: Record<VoiceKind, ('voiceName' | 'command' | 'url' | 'keyFile')[]> = {
  none: [],
  kokoro: ['voiceName'],
  piper: ['voiceName'],
  qwen3: ['voiceName'],
  say: ['voiceName'],
  command: ['command'],
  http: ['url', 'keyFile'],
  gemini: ['voiceName', 'keyFile'],
  openai: ['voiceName', 'url', 'keyFile'],
  elevenlabs: ['voiceName', 'keyFile'],
  azure: ['url', 'voiceName', 'keyFile'],
};
/** A stock voice of a model or service is nobody's own, and no voice at all neither. */
const STOCK_ONLY: VoiceKind[] = ['none', 'kokoro', 'piper', 'say'];
/** The language codes of a list as typed: separated by commas or spaces. */
const codesOf = (text: string) => text.split(/[\s,;]+/).filter(Boolean);
/** Where demos go when the settings name no directory (`DEFAULT_DEMO_DIRECTORY` of the demo skill, which the page cannot import). */
const DEFAULT_DEMO_DIRECTORY = '~/demos';

/**
 * The interface language, saved on its own, the page loading again in it; and the conversation
 * language, which agents write the owner in, saved on its own and taking effect with their next words.
 */
function LanguageBlock({ on }: { on: boolean }) {
  const [view, setView] = useLoaded(on, api.language);
  const { status, setStatus, failed, busy, act } = useAct();
  if (!view) return null;
  const l = t.config.language;
  const choose = (language: Language | null) =>
    act(async () => {
      setView(await api.saveLanguage(language));
      // the strings are set before the first render: the page loads again, keeping what is open
      reload();
    });
  // saved beside the interface language, which stays choosable meanwhile
  const converse = (conversation: Language | null) => {
    setStatus('');
    api.saveConversationLanguage(conversation).then(setView, failed);
  };
  return (
    <>
      <Head sub title={l.heading} file={view.file} />
      <Field label={l.title} hint={l.hint}>
        <select aria-label={l.title} value={view.chosen ?? ''} disabled={busy} onChange={(e) => choose((e.target.value || null) as Language | null)}>
          <option value="">{l.system(l.names[view.system])}</option>
          {LANGUAGES.map((x) => (
            <option key={x} value={x}>
              {l.names[x]}
            </option>
          ))}
        </select>
      </Field>
      <Field label={l.conversation} hint={l.conversationHint}>
        <select aria-label={l.conversation} value={view.conversationChosen ?? ''} disabled={busy} onChange={(e) => converse((e.target.value || null) as Language | null)}>
          <option value="">{l.asInterface(l.names[view.language])}</option>
          {LANGUAGES.map((x) => (
            <option key={x} value={x}>
              {l.names[x]}
            </option>
          ))}
        </select>
      </Field>
      {status && <p className="hint c-status">{status}</p>}
    </>
  );
}

/** Light or dark, or as the system: saved on its own, and the page takes it at once. */
function ThemeBlock({ on }: { on: boolean }) {
  const [view, setView] = useLoaded(on, api.theme);
  const { status, act } = useAct();
  if (!view) return null;
  const l = t.config.theme;
  const choose = async (theme: Theme | null) => {
    const before = view;
    setView({ ...view, chosen: theme });
    applyTheme(theme);
    if (await act(async () => setView(await api.saveTheme(theme)))) return;
    setView(before);
    applyTheme(before.chosen);
  };
  return (
    <>
      <Head sub title={l.title} hint={l.hint} file={view.file} />
      <Field label={l.title}>
        <Seg label={l.title} options={[null, ...THEMES]} value={view.chosen} name={(x) => (x ? l.names[x] : l.system)} onChange={choose} />
      </Field>
      {status && <p className="hint c-status">{status}</p>}
    </>
  );
}

/**
 * A setting that is on or off, saved on its own, the page following at once: whether the bar shows
 * the plan's usage limits, whether the page shows what the agents cost.
 */
function ToggleSetting({ on, load, save, text }: { on: boolean; load: () => Promise<{ file: string; on: boolean }>; save: (on: boolean) => Promise<{ file: string; on: boolean }>; text: { title: string; hint: string; label: string } }) {
  const [view, setView] = useLoaded(on, load);
  const { status, act } = useAct();
  if (!view) return null;
  return (
    <>
      <Head sub title={text.title} hint={text.hint} file={view.file} />
      <Field label={text.title}>
        <label className="c-check">
          <input type="checkbox" checked={view.on} onChange={(e) => act(async () => setView(await save(e.target.checked)))} />
          {text.label}
        </label>
      </Field>
      {status && <p className="hint c-status">{status}</p>}
    </>
  );
}

/**
 * The harness, model and effort of each group of agents, and what it switches to at the limit, each
 * in the menu a card's start button opens (`ModelMenu`): saved on each change, taken by the next
 * agent that starts. A harness not set up on this machine is shown but not offered; at the limit
 * only the other harness's models are, after "Wait".
 */
function AgentsBlock({ on }: { on: boolean }) {
  const [view, setView] = useLoaded(on, api.agents);
  usePendingModels(view, setView);
  const { status, busy, act } = useAct();
  if (!view) return null;
  const a = t.config.agents;
  const choose = (role: AgentRole, choice: Parameters<typeof api.saveAgents>[1]) => act(async () => setView(await api.saveAgents(role, choice)));
  const unready = view.harnesses.filter((h) => !h.ready && !h.loading);
  const onOpenCode = AGENT_ROLES.some((r) => view.agents[r].harness === 'opencode' || view.agents[r].fallback?.harness === 'opencode');
  return (
    <>
      <Head title={a.title} hint={a.hint(view.preset)} file={view.file} />
      <div className="cfg-agents">
        <span />
        <span className="hint">{a.harness}</span>
        <span className="hint">{a.fallback}</span>
        {AGENT_ROLES.map((role) => {
          const setting = view.agents[role];
          // the fallback runs on another harness, with the group's effort until one is chosen for it
          const others = HARNESSES.filter((h) => h !== setting.harness);
          const f = setting.fallback;
          const instead = f && f.harness !== setting.harness ? { harness: f.harness, model: f.model, effort: f.effort ?? setting.effort } : null;
          const name = a.roles[role].name;
          return (
            <Fragment key={role}>
              <div className="cfg-agent">
                {name}
                <span className="hint">{a.roles[role].hint}</span>
              </div>
              <ModelPicker
                name={`${name}: ${a.harness}`}
                label={onModelLabel(view, setting)}
                disabled={busy}
                menu={() => (
                  <ModelMenu
                    view={view}
                    onView={setView}
                    harnesses={HARNESSES}
                    on={setting}
                    onModel={(harness, model) => choose(role, { harness, model })}
                    onEffort={(effort) => choose(role, { effort })}
                  />
                )}
              />
              <ModelPicker
                name={`${name}: ${a.fallback}`}
                label={instead ? onModelLabel(view, instead) : a.wait}
                disabled={busy}
                menu={(close) => (
                  <ModelMenu
                    view={view}
                    onView={setView}
                    harnesses={others}
                    on={instead}
                    none={{ label: a.wait, onPick: () => (close(), choose(role, { fallback: null })) }}
                    onModel={(harness, model) => choose(role, { fallback: { harness, model, effort: instead?.effort ?? setting.effort } })}
                    onEffort={(effort) => instead && choose(role, { fallback: { ...instead, effort } })}
                  />
                )}
              />
            </Fragment>
          );
        })}
      </div>
      {HARNESSES.map((h) => (
        <HarnessUpdate key={h} harness={h} view={view} onView={setView} />
      ))}
      {unready.length > 0 && <p className="hint">{`${unready.map((h) => a.notReady(t.harnesses[h.id])).join(', ')}. ${a.setUp}`}</p>}
      {/* what OpenCode's models are like, once a group or its fallback runs there; and the machines where its agents would run without a sandbox, which they do only as the owner lets them */}
      {onOpenCode && <p className="hint cfg-warn">{a.opencodeHint}</p>}
      {(onOpenCode ? [...new Set([...unsandboxed(view.harnesses), ...view.withoutSandbox])] : view.withoutSandbox).map((host) => (
        <div key={host ?? ''} className="cfg-sandbox">
          <p className="hint cfg-warn">{a.noSandbox(host)}</p>
          <label className="c-check">
            <input type="checkbox" checked={view.withoutSandbox.includes(host)} disabled={busy} onChange={(e) => act(async () => setView(await api.allowWithoutSandbox(host, e.target.checked)))} />
            {a.withoutSandbox}
          </label>
        </div>
      ))}
      {status && <p className="hint c-status">{status}</p>}
    </>
  );
}

/**
 * Agents outside Obeya: whether each harness on this machine has the skill with which its agents
 * propose cards from any folder, and the button that installs it where it is missing or older.
 */
function OutsideSkillBlock({ on }: { on: boolean }) {
  const [view, setView] = useLoaded(on, api.outsideSkill);
  const { status, busy, act } = useAct();
  if (!view) return null;
  const o = t.config.outside;
  const due = view.harnesses.some((h) => h.state !== 'installed');
  return (
    <>
      <Head sub title={o.title} hint={o.hint} />
      {view.harnesses.length ? (
        <div className="cfg-outside">
          {view.harnesses.map((h) => (
            <div key={h.id} className="cfg-outside-row" title={h.file}>
              <span>{t.harnesses[h.id]}</span>
              <span className={h.state === 'installed' ? 'cfg-outside-on' : 'hint'}>{h.state === 'installed' ? (h.through ? o.through(t.harnesses[h.through]) : o.installed) : o[h.state]}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="hint">{o.none}</p>
      )}
      {due && (
        <button className="btn small" disabled={busy} onClick={() =>
            act(async () => {
              try {
                setView(await api.installOutsideSkill());
              } catch (e) {
                // where it could be written, it is there now
                setView(await api.outsideSkill());
                throw e;
              }
            })
          }>
          {view.harnesses.some((h) => h.state === 'missing') ? o.install : o.update}
        </button>
      )}
      {status && <p className="hint c-status">{status}</p>}
    </>
  );
}

/** How demos are narrated: saved on their own, read by the next render, so nothing restarts. */
function DemoBlock({ on, handle }: { on: boolean; /** Set to its draft, for the dialog that asks before closing. */ handle?: { current: DraftHandle | null } }) {
  const [view, setView] = useState<DemoSettingsView | null>(null);
  const [draft, setDraft] = useState<DemoSettings | null>(null);
  const [check, setCheck] = useState<DemoVoiceCheck | null>(null);
  const { status, setStatus, failed, busy, act } = useAct({ detail: ['voiceSample'] });
  const [sampling, setSampling] = useState(false);
  // the subtitle languages as typed, separators and all, while the field has them; the draft holds their codes
  const [subtitlesText, setSubtitlesText] = useState<string | null>(null);
  // one element for every sample: played once in the click, it may play later too (`listen`)
  const [audio] = useState(() => new Audio());
  useEffect(() => {
    if (!on) return;
    api.demoSettings().then((v) => {
      setView(v);
      setDraft(keptConfigDraft<DemoSettings>(sessionStorage, 'demo', v.settings) ?? v.settings);
      setStatus('');
    }, console.error);
  }, [on]);
  // a draft not saved yet is written down as it changes: closing the dialog or a reload brings it back
  useEffect(() => {
    if (view && draft) keepConfigDraft(sessionStorage, 'demo', draft, view.settings);
  }, [draft, view]);
  const installing = !!view?.job?.running;
  // the voice as it is being chosen: its problems, what it still needs installed
  useEffect(() => {
    if (!draft) return;
    let live = true;
    api.checkDemoVoice(draft).then((c) => live && setCheck(c), console.error);
    return () => {
      live = false;
    };
  }, [draft, installing]);
  // an installation runs on the server, or it counts the demos' space: follow it until it ends
  const counting = !!view?.space?.busy;
  usePoll(on && (installing || counting), () => api.demoSettings().then(setView), 1500);
  useEffect(() => () => audio.pause(), [audio]);
  if (!view || !draft) return null;
  const d = t.config.demo;
  const changed = JSON.stringify(draft) !== JSON.stringify(view.settings);
  const set = <K extends keyof DemoSettings>(k: K, v: DemoSettings[K]) => setDraft({ ...draft, [k]: v });
  const shown = check ?? view.check;
  const job = view.job?.voice === draft.voice ? view.job : undefined;
  const unknownCodes = (draft.subtitles ?? []).filter((c) => !knownLanguage(c));
  const save = async () => {
    const ok = await act(async () => {
      const v = await api.saveDemoSettings(draft);
      setView(v);
      setDraft(v.settings);
      setSubtitlesText(null);
    });
    if (ok) setStatus(d.saved);
    return ok;
  };
  if (handle)
    handle.current = {
      changed,
      save,
      discard: () => {
        setDraft(view.settings);
        setSubtitlesText(null);
      },
    };
  // installing and sampling leave Save as it is: the status line alone is theirs too
  const install = () => {
    setStatus('');
    api.installDemoVoice(draft).then(setView, failed);
  };
  const listen = async () => {
    setSampling(true);
    setStatus('');
    // Safari (WebKit) lets a page sound for about 10 s after a click, and a first sample
    // takes longer: started in the click, without a sample yet, the element may play when it comes
    const before = audio.src;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (before) URL.revokeObjectURL(before);
    audio.play().catch(() => {});
    try {
      const wav = await api.demoVoiceSample(draft);
      audio.src = URL.createObjectURL(wav);
      await audio.play();
    } catch (e) {
      failed(e);
    }
    setSampling(false);
  };
  const field = (k: (typeof VOICE_FIELDS)[VoiceKind][number]) => (
    <Field key={k} label={d.field[k](draft.voice)}>
      <input
        className="c-path"
        aria-label={d.field[k](draft.voice)}
        spellCheck={false}
        placeholder={d.placeholder[k](draft.voice)}
        value={draft[k] ?? ''}
        onChange={(e) => set(k, e.target.value || undefined)}
      />
    </Field>
  );
  return (
    <>
      <Head title={d.title} hint={d.hint} file={view.file} />
      <div className="cfg-cols">
        <div>
          <Field label={d.directory} hint={d.directoryHint(shown.directory)}>
            <input
              className="c-path"
              aria-label={d.directory}
              spellCheck={false}
              placeholder={DEFAULT_DEMO_DIRECTORY}
              value={draft.directory ?? ''}
              onChange={(e) => set('directory', e.target.value || undefined)}
            />
            {shown.directoryRelative && <p className="p-error">{d.directoryRelative}</p>}
          </Field>
          {view.space && <KeepFrames space={view.space} value={draft.keepFrames} onChange={(v) => set('keepFrames', v)} />}
          <Field label={d.language} hint={d.languageHint}>
            <select aria-label={d.language} value={draft.language} onChange={(e) => set('language', e.target.value as NarrationLanguage)}>
              {(Object.keys(d.languages) as NarrationLanguage[]).map((l) => (
                <option key={l} value={l}>
                  {d.languages[l]}
                </option>
              ))}
            </select>
          </Field>
          <Field label={d.subtitles} hint={d.subtitlesHint(d.languages[draft.language])}>
            <input
              className="c-path"
              aria-label={d.subtitles}
              spellCheck={false}
              placeholder={d.subtitlesPlaceholder}
              value={subtitlesText ?? (draft.subtitles ?? []).join(', ')}
              onChange={(e) => {
                setSubtitlesText(e.target.value);
                const codes = codesOf(e.target.value);
                set('subtitles', codes.length ? codes : undefined);
              }}
              onBlur={() => setSubtitlesText(null)}
            />
            {unknownCodes.length > 0 && <p className="p-error">{d.subtitlesUnknown(unknownCodes.join(', '))}</p>}
          </Field>
          <Field label={d.voice} hint={d.about[draft.voice]}>
            <select
              aria-label={d.voice}
              value={draft.voice}
              // another voice starts with its own fields, and is nobody's own until ticked; directory, frames and subtitles stay
              onChange={(e) =>
                setDraft({
                  language: draft.language,
                  voice: e.target.value as VoiceKind,
                  ...(draft.directory ? { directory: draft.directory } : {}),
                  ...(draft.keepFrames ? { keepFrames: draft.keepFrames } : {}),
                  ...(draft.subtitles ? { subtitles: draft.subtitles } : {}),
                })
              }
            >
              <option value="none">{d.voices.none}</option>
              {VOICE_GROUPS.map(({ group, voices }) => (
                <optgroup key={group} label={d.groups[group]}>
                  {voices
                    .filter((v) => v !== 'say' || view.platform === 'darwin' || draft.voice === 'say')
                    .map((v) => (
                      <option key={v} value={v}>
                        {d.voices[v]}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </Field>
          {VOICE_FIELDS[draft.voice].map(field)}
          {draft.voice === 'qwen3' &&
            LANGUAGES.map((l) => (
              <Field key={l} label={d.field.reference(d.languages[l])}>
                <input
                  className="c-path"
                  aria-label={d.field.reference(d.languages[l])}
                  spellCheck={false}
                  placeholder={d.placeholder.reference()}
                  value={draft.references?.[l] ?? ''}
                  onChange={(e) => {
                    const { [l]: _, ...others } = draft.references ?? {};
                    const references = { ...others, ...(e.target.value ? { [l]: e.target.value } : {}) };
                    set('references', Object.keys(references).length ? references : undefined);
                  }}
                />
                {shown.clips[l] && <p className="p-error">{d.clip[shown.clips[l]]}</p>}
              </Field>
            ))}
          <Field label="" hint={draft.voice === 'none' ? d.silentPerson : d.person[shown.person]}>
            {!STOCK_ONLY.includes(draft.voice) && (
              <label className="c-check">
                <input type="checkbox" checked={!!draft.ownVoice} onChange={(e) => set('ownVoice', e.target.checked || undefined)} />
                {d.ownVoice}
              </label>
            )}
          </Field>
          <Field label="">
            {job?.running ? (
              <p className="hint c-install">
                <span className="c-step">{d.installing}</span> <code>{job.line}</code>
              </p>
            ) : (
              !shown.install.installed && (
                <div className="c-install">
                  <p className="hint">{d.notInstalled(shown.install.missing.join(', '), fileSize(shown.install.mb * 1e6))}</p>
                  <button className="btn small" disabled={installing} onClick={install}>
                    {d.install(fileSize(shown.install.mb * 1e6))}
                  </button>
                </div>
              )
            )}
            {job?.error && !job.running && <p className="p-error">{d.installFailed(lastLine(job.error))}</p>}
            {shown.problems.map((p) => (
              <p key={p} className="p-error">
                {d.problem[p]}
              </p>
            ))}
            {draft.voice !== 'none' && (
              <button className="btn small" disabled={sampling || !shown.install.installed || !!shown.problems.length || !!shown.clips[draft.language]} onClick={listen}>
                {sampling ? d.sampling : d.listen}
              </button>
            )}
          </Field>
          <div className="cfg-actions">
            <button className="btn primary" disabled={!changed || busy || unknownCodes.length > 0} onClick={save}>
              {d.save}
            </button>
            {changed && (
              <button
                className="btn"
                disabled={busy}
                onClick={() => {
                  setDraft(view.settings);
                  setSubtitlesText(null);
                }}
              >
                {t.config.reset}
              </button>
            )}
            {status && <span className="hint c-status">{status}</span>}
          </div>
        </div>
        <SetupBlock draft={draft} installing={installing} />
      </div>
    </>
  );
}

/** Which Cloudflare account a new site goes into: that of a site this machine deploys to (its name), this machine's login (''), or another account by its API token ('token'). */
interface CloudflareWay {
  account: string;
  token: string;
  accountId: string;
}

/** The choice as the server takes it. */
const cloudflareHow = (w: CloudflareWay): SiteHow => (w.account === 'token' ? { token: w.token, ...(w.accountId.trim() ? { accountId: w.accountId.trim() } : {}) } : w.account ? { account: w.account } : {});

/** Where Cloudflare's API tokens are made. */
const CLOUDFLARE_TOKENS = 'https://dash.cloudflare.com/profile/api-tokens';

/**
 * The Cloudflare account a new site goes into: that of a site this machine deploys to already
 * (`accounts`, by site), this machine's own login (logging in in the browser where there is none),
 * or another account, by an API token pasted here, which leaves the machine's login as it is.
 */
function CloudflareAccount({ accounts, way, onChange, disabled }: { accounts: string[]; way: CloudflareWay; onChange: (way: CloudflareWay) => void; disabled?: boolean }) {
  const a = t.config.personal;
  return (
    <div className="site-account">
      <label>
        <span className="hint">{a.account}</span>
        <select aria-label={a.account} value={way.account} disabled={disabled} onChange={(e) => onChange({ ...way, account: e.target.value })}>
          {accounts.map((x) => (
            <option key={x} value={x}>
              {a.accountOf(x)}
            </option>
          ))}
          <option value="">{a.accountLogin}</option>
          <option value="token">{a.accountToken}</option>
        </select>
      </label>
      {way.account === 'token' && (
        <>
          <label>
            <span className="hint">
              {a.tokenLabel}{' '}
              <a href={CLOUDFLARE_TOKENS} target="_blank" rel="noreferrer">
                {a.tokenLink}
              </a>
            </span>
            <input className="c-path" type="password" autoComplete="off" spellCheck={false} aria-label={a.tokenLabel} value={way.token} disabled={disabled} onChange={(e) => onChange({ ...way, token: e.target.value })} />
          </label>
          <label>
            <span className="hint">{a.accountIdLabel}</span>
            <input className="c-path" spellCheck={false} aria-label={a.accountIdLabel} value={way.accountId} disabled={disabled} onChange={(e) => onChange({ ...way, accountId: e.target.value })} />
          </label>
        </>
      )}
    </div>
  );
}

/** The hosts the personal site may be set up at, in the switcher's order: a public GitHub repository works with any account. */
type PersonalHost = 'github-public' | 'github' | 'cloudflare';
const PERSONAL_HOSTS: PersonalHost[] = ['github-public', 'github', 'cloudflare'];

/** The host chosen for a new site, and a connection code pasted but not sent yet: they survive closing the dialog. */
const PERSONAL_HOST_KEY = 'obeya-personal-host';
const PERSONAL_CODE_KEY = 'obeya-personal-code';

/**
 * The owner's personal demo site: set up at Cloudflare Pages or GitHub Pages with one button, or
 * connected with another machine's code; once there, its address, the code for another machine, the
 * private repositories ticked for it, and removing it from this machine.
 */
function PersonalSiteBlock({ on }: { on: boolean }) {
  const [view, setView] = useLoaded(on, api.personalSite);
  const [host, setHost] = useState<PersonalHost>(() => PERSONAL_HOSTS.find((h) => h === read(session, PERSONAL_HOST_KEY)) ?? PERSONAL_HOSTS[0]!);
  const [way, setWay] = useState<CloudflareWay | null>(null);
  const [code, setCode] = useState(() => read(session, PERSONAL_CODE_KEY) ?? '');
  const [connecting, setConnecting] = useState(() => !!read(session, PERSONAL_CODE_KEY));
  const [copied, copy] = useCopy(1500);
  // the connection code, at hand before the click: the clipboard takes it within the click
  const [connection, setConnection] = useState('');
  const [removing, setRemoving] = useState(false);
  const { status, act: run } = useAct();
  const p = t.config.personal;
  const box = useRef<HTMLDivElement>(null);
  // opened from a card's hint: it comes into view
  useEffect(() => {
    if (!on || !view || !flag(session, PERSONAL_SHOW_KEY)) return;
    setFlag(session, PERSONAL_SHOW_KEY, false);
    // the demo settings above load meanwhile and push it down: scrolled once they stand
    const at = setTimeout(() => box.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 400);
    return () => clearTimeout(at);
  }, [on, !!view]);
  const running = !!view?.job?.running;
  // a setup runs on the server, with a login in the browser maybe: follow it until it ends
  usePoll(on && running, () => api.personalSite().then(setView), 1000);
  useEffect(() => {
    if (view?.site) api.personalSiteCode().then((c) => setConnection(c.code), console.error);
  }, [view?.site?.url]);
  useEffect(() => void write(session, PERSONAL_HOST_KEY, host), [host]);
  useEffect(() => void write(session, PERSONAL_CODE_KEY, code || null), [code]);
  if (!view) return null;
  const act = (fn: () => Promise<PersonalSiteView>) => run(async () => setView(await fn()));
  // the first site's account, until the owner chooses
  const chosen: CloudflareWay = way ?? { account: view.cloudflareAccounts[0] ?? '', token: '', accountId: '' };
  const setUp = (h: PersonalHost) => {
    setHost(h);
    void act(() => (h === 'cloudflare' ? api.setUpPersonalSite('cloudflare', cloudflareHow(chosen)) : api.setUpPersonalSite('github', h === 'github-public' ? { public: true } : {})));
  };
  const job = view.job;
  const site = view.site;
  return (
    <div className="personal-site" ref={box}>
      <Head title={p.title} hint={p.hint} />
      {!site ? (
        <div className="cfg-narrow">
          <Seg label={p.title} options={PERSONAL_HOSTS} value={host} name={(h) => p.hosts[h]} onChange={setHost} disabled={running} />
          <p className="hint">{p.notes[host]}</p>
          {host === 'cloudflare' && <CloudflareAccount accounts={view.cloudflareAccounts} way={chosen} onChange={setWay} disabled={running} />}
          <button className="btn primary" disabled={running || (host === 'cloudflare' && chosen.account === 'token' && !chosen.token.trim())} onClick={() => setUp(host)}>
            {running ? p.settingUp : p.setup}
          </button>
          {job && (job.running || !job.error) && job.lines.length > 0 && <p className="hint c-install">{job.lines.at(-1)}</p>}
          {job?.error && !job.running && (
            <p className="p-error">
              {p.failed} {job.error}
            </p>
          )}
          {job?.error && !job.running && job.offer === 'cloudflare' && (
            <button className="btn small" onClick={() => setUp('cloudflare')}>
              {p.tryCloudflare}
            </button>
          )}
          {host !== 'github-public' && <p className="hint">{p.unlistedNote}</p>}
          {!connecting ? (
            <p className="hint personal-connect">
              <button className="link" onClick={() => setConnecting(true)}>
                {p.connect}
              </button>{' '}
              · {p.connectIntro}
            </p>
          ) : (
            <Field label={p.connect} hint={p.connectHint}>
              <textarea className="c-path" rows={3} spellCheck={false} placeholder="obeya-site:…" aria-label={p.connect} value={code} onChange={(e) => setCode(e.target.value)} />
              <div className="personal-actions">
                <button
                  className="btn"
                  disabled={!code.trim()}
                  onClick={async () => {
                    if (await act(() => api.connectPersonalSite(code))) {
                      setCode('');
                      setConnecting(false);
                    }
                  }}
                >
                  {p.connectGo}
                </button>
              </div>
            </Field>
          )}
        </div>
      ) : (
        <div className="cfg-narrow">
          <p className="personal-url">
            <a href={site.url} target="_blank" rel="noreferrer">
              {site.url.replace(/^https:\/\//, '').replace(/\/$/, '')}
            </a>
            <span className="hint"> · {p.at(p.hostNames[site.host], site.project)}</span>
          </p>
          <p className="hint">
            {p.example} <code>{site.example.replace(/^https:\/\//, '')}</code>
          </p>
          {site.needs && <p className="p-error">{p.needs(site.needs)}</p>}
          {!site.listed && <p className="hint">{p.unlistedNote}</p>}
          <Field label={p.privateRepos} hint={p.privateHint}>
            {view.privateRepos.length ? (
              <div className="personal-private">
                {view.privateRepos.map((r) => (
                  <label key={r.path} className="c-check" title={r.path}>
                    <input type="checkbox" checked={r.allowed} aria-label={p.privateAllow(r.name)} onChange={(e) => void act(() => api.allowPrivateRepo(r.path, e.target.checked))} />
                    {r.name}
                    {r.ownSite && <span className="hint"> · {p.ownSite}</span>}
                  </label>
                ))}
              </div>
            ) : (
              <p className="hint">{p.privateNone}</p>
            )}
          </Field>
          <Field label={p.approvedRepos} hint={p.approvedHint}>
            {view.approvedRepos.length ? (
              <div className="personal-private">
                {view.approvedRepos.map((r) => (
                  <label key={r.path} className="c-check" title={r.path}>
                    <input type="checkbox" checked={r.on} disabled={r.bySettings} aria-label={p.approvedOn(r.name)} onChange={(e) => void act(() => api.shareApprovedRepo(r.path, e.target.checked))} />
                    {r.name}
                    {r.bySettings && <span className="hint"> · {p.bySettings}</span>}
                  </label>
                ))}
              </div>
            ) : (
              <p className="hint">{p.approvedNone}</p>
            )}
          </Field>
          <Field label={p.codeLabel} hint={p.codeHint}>
            <div className="personal-actions">
              <button className="btn small" disabled={!connection} onClick={() => copy(connection)}>
                {copied ? t.copied : p.code}
              </button>
            </div>
          </Field>
          <div className="personal-actions">
            {!removing ? (
              <button className="btn small" title={p.removeHint} onClick={() => setRemoving(true)}>
                {p.remove}
              </button>
            ) : (
              <>
                <button
                  className="btn small danger"
                  onClick={async () => {
                    setRemoving(false);
                    await act(() => api.removePersonalSite());
                  }}
                >
                  {p.removeConfirm}
                </button>
                <button className="btn small" onClick={() => setRemoving(false)}>
                  {t.config.reset}
                </button>
              </>
            )}
          </div>
          {removing && <p className="hint">{p.removeWarning}</p>}
        </div>
      )}
      {status && <p className="p-error">{status}</p>}
    </div>
  );
}

/** The days choosable for keeping a demo's frames, besides one the settings name already. */
const KEEP_CHOICES = [7, 14, 30, 90, 'always'] as const;

/**
 * How long a demo's frames stay after its last render, and what the demos take on disk: counted on the
 * server, which the section follows while it counts. Choosing what applies anyway names nothing.
 */
function KeepFrames({ space, value, onChange }: { space: DemoSpaceView; value: DemoSettings['keepFrames']; onChange: (v: DemoSettings['keepFrames']) => void }) {
  const d = t.config.demo;
  const fallback = space.defaultDays ?? 'always';
  const shown = value ?? fallback;
  const choices = KEEP_CHOICES.some((c) => c === shown) ? KEEP_CHOICES : [...KEEP_CHOICES.slice(0, -1), shown, 'always' as const].sort((a, b) => (a === 'always' ? 1 : b === 'always' ? -1 : a - b));
  const label = (c: number | 'always') => (c === fallback ? d.keepDefault(d.keepFor(c)) : d.keepFor(c));
  const { used, freed, busy } = space;
  return (
    <Field label={<>{d.keepFrames} <Info text={d.keepFramesInfo} /></>}>
      <select
        aria-label={d.keepFrames}
        value={String(shown)}
        onChange={(e) => {
          const v = e.target.value === 'always' ? 'always' : Number(e.target.value);
          onChange(v === fallback ? undefined : v);
        }}
      >
        {choices.map((c) => (
          <option key={c} value={String(c)}>
            {label(c)}
          </option>
        ))}
      </select>
      <p className="hint">
        {used ? d.used(fileSize(used.bytes), fileSize(used.work)) : d.counting}
        {used && busy && ` ${d.recounting}`}
      </p>
      {freed && <p className="hint">{d.freed(snoozeWhen(freed.at), freed.demos, fileSize(freed.bytes))}</p>}
    </Field>
  );
}

/**
 * What a render needs on this machine besides the voice (that has its own lines above), each
 * missing piece with how to install it here. Checked again after an installation, and on request.
 */
function SetupBlock({ draft, installing }: { draft: DemoSettings; installing: boolean }) {
  const [setup, setSetup] = useState<SetupCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const s = t.config.setup;
  const recheck = () => {
    setChecking(true);
    return api
      .demoSetup(draft)
      .then(setSetup, console.error)
      .finally(() => setChecking(false));
  };
  useEffect(() => {
    if (!installing) recheck();
  }, [installing]);
  if (!setup) return null;
  const items = setup.items.filter((i) => i.id !== 'voice');
  return (
    <div className="c-setup">
      <Head sub title={s.title} hint={s.hint(platformName(setup))} />
      <SetupList items={items} name={(i) => s.names[i.id]} state={demoState} />
      {!items.some((i) => i.state === 'missing') && <p className="hint">{items.some((i) => i.state === 'later') ? s.readyLater : s.ready}</p>}
      <p className="hint">
        {s.guide} <code>docs/demo-setup.md</code>
      </p>
      <button className="btn small" disabled={checking} onClick={recheck}>
        {checking ? s.checking : s.recheck}
      </button>
    </div>
  );
}

/**
 * What the owner's voice input needs on this machine, with one button that loads the speech
 * recognition (fetching it the first time) and measures it, and a cloud service instead. Follows
 * an installation until it ends.
 */
function VoiceBlock({ on }: { on: boolean }) {
  const [view, setView] = useState<VoiceSetupView | null>(null);
  const { status, act } = useAct();
  const [checking, setChecking] = useState(false);
  const recheck = () => {
    setChecking(true);
    return api
      .voiceSetup()
      .then(setView, console.error)
      .finally(() => setChecking(false));
  };
  useEffect(() => {
    if (on) recheck();
  }, [on]);
  const running = !!view?.job?.running;
  usePoll(on && running, () => api.voiceSetup().then(setView), 1500);
  if (!view) return null;
  const v = t.config.voice;
  const s = t.config.setup;
  const install = () => act(async () => setView(await api.installVoice()));
  const blocked = view.items.some((i) => i.state === 'missing');
  return (
    <div className="c-setup">
      <Head title={v.title} hint={v.hint(platformName(view))} />
      <SetupList items={view.items} name={(i) => v.names[i.id]} state={voiceState} action={(i) => i.id === 'recognition' && <RecognitionDetail item={i} busy={running} changed={recheck} />} />
      {view.listen === 'faster' && <p className="hint">{v.faster}</p>}
      {view.job?.running ? (
        <p className="hint c-install">
          <span className="c-step">{v.step[view.job.step]}</span>
        </p>
      ) : view.fetch.mb ? (
        <div className="c-install">
          <button className="btn small" disabled={blocked} onClick={install}>
            {v.install(fileSize(view.fetch.mb * 1e6))}
          </button>
        </div>
      ) : (
        !blocked && <p className="hint">{v.ready}</p>
      )}
      {view.job?.error && !view.job.running && <p className="p-error">{v.failed(lastLine(view.job.error))}</p>}
      {status && <p className="hint c-status">{status}</p>}
      <button className="btn small" disabled={checking || running} onClick={recheck}>
        {checking ? s.checking : s.recheck}
      </button>
      <Head sub title={v.converse.title} hint={v.converse.hint} />
      <ConverseCloudDetail converse={view.converse} groqKey={view.groqKey} changed={recheck} />
    </div>
  );
}

interface CanvasProps {
  n: number;
  canvas: CanvasConfig;
  /** Where the canvases are saved, behind an info icon at its title. */
  file?: string;
  /** What to know about where they are saved, under its title: Obeya runs from the command line. */
  notice?: string;
  /** The repositories are being checked: their ids and settings are still to come. */
  checking: boolean;
  resolved: ConfigChecked['resolved'][number];
  running: string[];
  /** The id of the running canvas this one is: a new name keeps it. */
  pin?: string;
  /** The configuration shown is the one saved: a running canvas is the one shown. */
  saved: boolean;
  problems: ConfigProblem[];
  focus: ConfigFocus | null;
  /** Has the Coordinator create a task that fixes a problem; only for the configuration as saved, which is what it reads. */
  ask?: Ask;
  onRecheck: () => void;
  onReload: () => Promise<void>;
  /** Saves the dialog's changes before settings are taken over for everyone; none where saving restarts Obeya. */
  prepare?: () => Promise<boolean>;
  onChange: (c: CanvasConfig | null) => void;
  /** Moves it one place up or down; none while it is the only canvas. */
  onMove?: (earlier: boolean) => void;
  /** It is the last canvas: it cannot move down. */
  last?: boolean;
  /** The id it is saved under, which deleting it goes by. */
  deletes?: string;
  /** Deletes it at once, apart from the draft; none for a canvas not saved yet, which its bin just takes out of the draft. */
  onDelete?: () => Promise<void>;
  /** The draft holds changes, which stay waiting for Save when it is deleted. */
  othersChanged?: boolean;
}

/** A canvas as its own page: its title with id, order and removal, its name, then each repository with its settings. */
function CanvasBlock({ n, canvas, file, notice, checking, resolved, running, pin, saved, problems, focus, ask, onRecheck, onReload, prepare, onChange, onMove, last, deletes, onDelete, othersChanged }: CanvasProps) {
  // the panel that deletes it, under its title line
  const [deleting, setDeleting] = useState(false);
  const fresh = resolved && !running.includes(resolved.id);
  // the Coordinator of the canvas with the problem, where it runs: a card for it goes there
  const askHere = ask && ((text: string) => ask(text, resolved && running.includes(resolved.id) ? resolved.id : undefined));
  const here = t.config.canvas(n + 1);
  const setRepo = (i: number, r: RepoConfig | null) => onChange({ ...canvas, repos: r ? canvas.repos.map((x, j) => (j === i ? r : x)) : canvas.repos.filter((_, j) => j !== i) });
  // the repository shown: the home one, or the one with the field to show
  const [tab, setAt] = useState(0);
  useEffect(() => {
    const i = focus && resolved?.id === focus.canvas ? resolved.repos.findIndex((r) => r?.id === focus.repo) : -1;
    if (i >= 0) setAt(i);
  }, [focus, resolved?.id]);
  const at = Math.min(tab, canvas.repos.length - 1);
  const repo = canvas.repos[at];
  const takeover: Takeover = { saved, can: saved || !!prepare, ready: async () => saved || ((await prepare?.()) ?? false), onReload };
  return (
    <div className="cfg-canvas">
      <header className={file ? 'cfg-head cfg-has-info' : 'cfg-head'}>
        <div className="cfg-canvas-head">
          <h3>
            {canvas.name?.trim() || resolved?.name || here}
            {file && <FileInfo file={file} />}
          </h3>
          {resolved && (
            <span className={fresh ? 'c-id fresh' : 'c-id'}>
              {canvasPath(resolved.id)} · {fresh ? t.config.fresh : t.config.runs}
            </span>
          )}
          {onMove && (
            <span className="qmoves">
              {[true, false].map((earlier) => {
                const label = earlier ? t.config.moveUp : t.config.moveDown;
                return (
                  <button key={label} className="btn qmove" disabled={earlier ? n === 0 : last} title={label} aria-label={label} onClick={() => onMove(earlier)}>
                    {earlier ? '↑' : '↓'}
                  </button>
                );
              })}
            </span>
          )}
          <RemoveButton label={onDelete ? t.config.deleteCanvas : t.config.removeCanvas} pressed={onDelete ? deleting : undefined} onClick={() => (onDelete ? setDeleting(!deleting) : onChange(null))} />
        </div>
        {deletes && onDelete && deleting && (
          <DeletePanel id={deletes} name={canvas.name?.trim() || resolved?.name || here} repos={canvas.repos.length} othersChanged={!!othersChanged} onDelete={onDelete} onCancel={() => setDeleting(false)} />
        )}
        {notice && <p className="hint">{notice}</p>}
        <p className="hint">{t.config.settings.hint}</p>
      </header>
      {checking && <p className="hint">{t.config.checking}</p>}
      <Field label={t.config.name} hint={fresh ? t.config.freshHint : undefined}>
        <input
          className="cfg-name"
          aria-label={t.config.name}
          value={canvas.name ?? ''}
          placeholder={resolved && !canvas.name ? t.config.nameAuto(resolved.name) : t.config.name}
          onChange={(e) => {
            const { name: _, ...rest } = canvas;
            const kept = pin && !rest.id ? { ...rest, id: pin } : rest;
            onChange(e.target.value ? { ...kept, name: e.target.value } : kept);
          }}
        />
      </Field>
      {problems
        .filter((p) => p.repo === undefined)
        .map((p, k) => (
          <Problem key={k} problem={p} where={here} ask={askHere} retried={askHere && onRecheck} />
        ))}
      {/* its repositories as tabs, one shown at a time, with the problems of each counted on it */}
      <Field label={t.config.repos}>
        <div className="cfg-repo-tabs">
          <div className="seg" role="tablist" aria-label={t.config.repos}>
            {canvas.repos.map((r, i) => {
              const k = problems.filter((p) => p.repo === i).length;
              return (
                <button key={i} type="button" role="tab" aria-selected={i === at} className={i === at ? 'on' : undefined} onClick={() => setAt(i)}>
                  {repoName(r, resolved?.repos[i])}
                  {k > 0 && <span className="n err">{k}</span>}
                </button>
              );
            })}
          </div>
          <button
            className="btn small"
            onClick={() => {
              onChange({ ...canvas, repos: [...canvas.repos, { path: '' }] });
              setAt(canvas.repos.length);
            }}
          >
            {t.config.addRepo}
          </button>
        </div>
      </Field>
      {repo && (
        <RepoRow
          key={at}
          repo={repo}
          home={at === 0}
          resolved={resolved?.repos[at]}
          {...(resolved ? { canvasId: resolved.id } : {})}
          problems={problems.filter((p) => p.repo === at)}
          {...(focus && resolved?.id === focus.canvas && resolved.repos[at]?.id === focus.repo ? { focus } : {})}
          where={`${here}, ${t.config.repoAt(repo.path)}`}
          ask={askHere}
          onRecheck={onRecheck}
          takeover={takeover}
          onChange={(x) => {
            setRepo(at, x);
            if (!x) setAt(Math.max(0, at - 1));
          }}
        />
      )}
    </div>
  );
}

interface RepoProps {
  repo: RepoConfig;
  home: boolean;
  resolved?: ResolvedCanvas['repos'][number];
  /** The canvas the repository is on, as checked: where a card for it goes, once the dialog's changes are saved. */
  canvasId?: string;
  problems: ConfigProblem[];
  /** Its clone count or slots to scroll to and focus: the dialog was opened from a card waiting for a free clone or slot. */
  focus?: ConfigFocus;
  /** Where it is, for a request to the Coordinator. */
  where: string;
  ask?: (text: string) => void;
  /** Checks the configuration again: git was set up in the repository's folder. */
  onRecheck: () => void;
  takeover: Takeover;
  onChange: (r: RepoConfig | null) => void;
}

/** A repository's name on its tab: its id once checked, else its folder's name. */
const repoName = (repo: RepoConfig, resolved: ResolvedCanvas['repos'][number] | undefined) => resolved?.id ?? (repo.path.trim().split(/[\\/]/).filter(Boolean).pop() || t.config.newRepo);

/** What "For everyone" needs of the dialog: whether the canvases are as saved (what is taken over), how to save them first, how to read them again. */
interface Takeover {
  saved: boolean;
  /** They are saved, or can be saved first: not where saving restarts Obeya. */
  can: boolean;
  /** Saves the dialog's changes where they are not saved yet; says whether the canvases are as saved now. */
  ready: () => Promise<boolean>;
  /** Reads the saved configuration again: the server changed it. */
  onReload: () => Promise<void>;
}

function RepoRow({ repo, home, resolved, canvasId, problems, focus, where, ask, onRecheck, takeover, onChange }: RepoProps) {
  const clonesBox = useRef<HTMLDivElement>(null);
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    const box = clonesBox.current;
    if (!focus || focus.field === 'settings' || !box) return;
    box.scrollIntoView({ block: 'center' });
    box.querySelector<HTMLInputElement>(focus.field === 'slots' ? '.cfg-slots input' : '.cfg-clone-count input')?.focus({ preventScroll: true });
    setFlash(true);
    const h = setTimeout(() => setFlash(false), 2400);
    return () => clearTimeout(h);
  }, [focus]);
  // a path without a repository that is a folder: git can be set up there
  const noGit = useFolderWithoutGit(problems.some((p) => p.code === 'notRepo') ? repo.path.trim() : '');
  // a folder without git has neither clones nor slots: every card works in the folder itself
  const folder = repo.git === false;
  // where work lands on the repository's main, its own folder listed as a clone is none: work lands there (as the server has it)
  const landsHere = (repo.settings?.land ?? resolved?.values.land.value) === 'main';
  const itself = (w: string) => landsHere && w.trim().replace(/\/+$/, '') === repo.path.trim().replace(/\/+$/, '');
  // clones the configuration names here (to make, existing ones) put the repository in clones whatever its settings say
  const named = !!repo.clones || (repo.workspaces ?? []).some((w) => w.trim() && !itself(w));
  const base = resolved?.values.workspaces;
  // what the repository's settings say without this machine's, where the check could tell it apart from the clones named
  const known = base && base.source !== 'clones' ? base.value : undefined;
  const own = repo.settings?.workspaces;
  const workIn = named ? 'clones' : (own ?? known ?? resolved?.workspaces ?? 'worktrees');
  const clones = !folder && workIn === 'clones';
  const existing = useRef<HTMLTextAreaElement>(null);
  const existingText = (repo.workspaces ?? []).join('\n');
  useFitHeight(existing, existingText, clones);
  // the clones named here, put aside while the owner switches to worktrees, back with a switch to clones
  const parked = useRef<Pick<RepoConfig, 'clones' | 'workspaces'>>({});
  const without = <K extends keyof RepoConfig>(k: K, v: RepoConfig[K] | undefined, from: RepoConfig = repo): RepoConfig => {
    const next = { ...from };
    if (v === undefined) delete next[k];
    else next[k] = v;
    return next;
  };
  // "Agents work in": this machine's setting where the repository's says otherwise; worktrees put the clones named aside
  const setWorkIn = (mode: 'clones' | 'worktrees') => {
    if (mode === workIn) return;
    const { workspaces: _, ...others } = repo.settings ?? {};
    const settings = known === mode ? others : { ...others, workspaces: mode };
    let next = without('settings', Object.keys(settings).length ? settings : undefined);
    if (mode === 'worktrees') {
      parked.current = { ...(repo.clones !== undefined ? { clones: repo.clones } : {}), ...(repo.workspaces ? { workspaces: repo.workspaces } : {}) };
      next = without('workspaces', undefined, without('clones', undefined, next));
    } else next = { ...next, ...parked.current };
    onChange(next);
  };
  const source = named ? t.config.settings.source.clones : own !== undefined ? t.config.settings.source.machine : base ? t.config.settings.source[base.source] : undefined;
  const listed = (repo.workspaces ?? []).filter((w) => w.trim() && !itself(w)).length;
  // what saving does to the clones registered now: those it no longer names leave the pool, a card's once it is done
  const leaving = resolved?.leaving?.length ? <p className="hint cfg-clone-leaving">{t.config.cloneLeaving(resolved.leaving.map((c) => (c.card ? { ...c, card: plain(c.card) } : c)))}</p> : null;
  const slots = (hint: string, placeholder: string) => (
    <Field className="cfg-slots" label={<>{t.config.slots} <Info text={hint} /></>}>
      <input type="number" min={0} max={20} aria-label={t.config.slots} placeholder={placeholder} value={repo.slots ?? ''} onChange={(e) => onChange(without('slots', slotsOf(e.target.value)))} />
      {leaving}
    </Field>
  );
  // what went wrong with the system's folder dialog, under the path
  const [pickFailed, setPickFailed] = useState('');
  // another folder, typed or picked: whether it goes without git is chosen for it anew
  const setPath = (path: string) => {
    const { git: _, ...rest } = repo;
    onChange({ ...rest, path });
  };
  // a repository of the canvas: its path, what is wrong with it, then where its agents work and its settings, each group under a heading
  return (
    <section className="cfg-repo">
      <Field label={t.config.path} hint={home || folder ? [...(home ? [t.config.home] : []), ...(folder ? [t.config.folderMode] : [])].join(' · ') : undefined}>
        <div className="cfg-repo-path">
          <input className="c-path" aria-label={t.config.path} value={repo.path} placeholder={t.config.path} spellCheck={false} onChange={(e) => setPath(e.target.value)} />
          <FolderPick prompt={t.config.pickPrompt} onPick={setPath} onOpen={() => setPickFailed('')} onError={(e) => setPickFailed(failText(e))} />
          <RemoveButton label={t.config.removeRepo} onClick={() => onChange(null)} />
        </div>
        {pickFailed && <p className="hint c-status cfg-pick-failed">{pickFailed}</p>}
      </Field>
      {problems.map((p, k) => (
        <div key={k} className="cfg-repo-problem">
          <Problem problem={p} where={where} ask={ask} retried={ask && onRecheck} />
          {p.code === 'noCommit' && <GitSetup key={repo.path.trim()} path={repo.path.trim()} confirm={t.setup.git.commit} onDone={onRecheck} />}
          {p.code === 'notRepo' && noGit && <GitSetup key={noGit} path={noGit} confirm={t.setup.git.confirm} onDone={onRecheck} onFolder={() => onChange({ path: repo.path, git: false, ...(repo.settings ? { settings: repo.settings } : {}) })} />}
          {p.code === 'untrusted' && resolved?.trust && <TrustCommands path={repo.path} trust={resolved.trust} onDone={onRecheck} />}
        </div>
      ))}
      {/* a repository without settings of its own, or with an adapter module that said them: a card on its canvas writes them, also before the canvas is saved */}
      {canvasId && resolved && !folder && (resolved.adapterGone || !fromRepository(resolved.values)) && <AdapterSetup canvas={canvasId} repo={resolved.id} takeover={takeover} />}
      {!folder && (resolved || clones) && (
        <div ref={clonesBox} className={flash ? 'cfg-group flash' : 'cfg-group'}>
          <h5 className="cfg-group-head">{t.config.groups.workspaces}</h5>
          <div className="cfg-field cfg-setting cfg-has-info">
            <div className="cfg-label">
              {t.config.settings.workspaces}
              {source && <span className={source === t.config.settings.source.machine ? 'cfg-source here' : 'cfg-source'}>{source}</span>}
              <Info text={t.config.settings.workspacesHint} />
            </div>
            <div className="cfg-control">
              <Seg label={t.config.settings.workspaces} options={['worktrees', 'clones'] as const} value={workIn} name={(x) => t.config.settings.workIn[x]} onChange={setWorkIn} />
            </div>
          </div>
          {clones ? (
            <>
              <Field label={t.config.workspaces}>
                <textarea
                  ref={existing}
                  className="cfg-existing"
                  rows={2}
                  spellCheck={false}
                  aria-label={t.config.workspaces}
                  value={existingText}
                  onChange={(e) => {
                    const list = e.target.value.split('\n');
                    onChange(without('workspaces', list.some((w) => w.trim()) ? list : undefined));
                  }}
                />
                {(repo.workspaces ?? []).some(itself) && <p className="hint">{t.config.cloneIsRepo}</p>}
              </Field>
              <Field className="cfg-clone-count" label={<>{t.config.clones} <Info text={t.config.clonesHint} /></>}>
                <input type="number" min={0} max={20} aria-label={t.config.clones} placeholder="0" value={repo.clones ?? ''} onChange={(e) => onChange(without('clones', Number(e.target.value) || undefined))} />
                {listed + (repo.clones ?? 0) + (repo.hosts ?? []).reduce((n, h) => n + h.clones, 0) === 0 ? (
                  <p className="hint warn">{t.config.noClones}</p>
                ) : (
                  <p className="hint">{t.config.cloneTotal(listed, repo.clones ?? 0)}</p>
                )}
              </Field>
              {slots(t.config.slotsHint, t.config.slotsAll)}
            </>
          ) : (
            slots(t.config.slotsWorktreesHint, t.config.slotsAny)
          )}
          <Field className="cfg-wide" label={<>{t.config.hosts} <Info text={t.config.hostsHint} /></>}>
            <Hosts hosts={repo.hosts ?? []} onChange={(hosts) => onChange(without('hosts', hosts.length ? hosts : undefined))} />
            {/* worktrees here are never short: nothing goes on to another machine by itself */}
            {!clones && !!repo.hosts?.length && repo.slots === undefined && <p className="hint">{t.config.hostsNoSlots}</p>}
          </Field>
        </div>
      )}
      {resolved?.entries && (
        <div className="cfg-group">
          <h5 className="cfg-group-head">{t.config.groups.entries}</h5>
          <div className="cfg-field cfg-setting">
            <div className="cfg-label">{t.config.proposals.label}</div>
            <div className="cfg-control">
              {ENTRY_KINDS.map((k) => (
                <label key={k} className="c-check">
                  <input type="checkbox" checked={!!repo[ENTRY_SETTING[k]]} onChange={(e) => onChange(without(ENTRY_SETTING[k], e.target.checked || undefined))} />
                  {k === 'issue' ? t.config.proposals.issues : t.config.proposals.prs}
                </label>
              ))}
              <p className="hint">{t.config.proposals.hint}</p>
            </div>
          </div>
        </div>
      )}
      {!folder && resolved?.github && <GithubAccount github={resolved.github} value={repo.githubAccount} onChange={(a) => onChange(without('githubAccount', a))} />}
      {resolved && (
        <RepoSettingsBlock
          show={focus?.field === 'settings' ? focus : undefined}
          folder={folder}
          repo={repo}
          values={resolved.values}
          shareTo={resolved.shareTo}
          shareDirect={!!resolved.shareDirect}
          takeover={takeover}
          onChange={(settings) => onChange(without('settings', settings))}
        />
      )}
    </section>
  );
}

/**
 * The GitHub CLI's account the repository works as on this machine (`RepoConfig.githubAccount`):
 * automatic, or one of the accounts gh is logged into on its host, all in view at once (a machine
 * has few); one set that gh no longer has stays listed, marked, so it is seen rather than silently
 * replaced.
 */
function GithubAccount({ github, value, onChange }: { github: NonNullable<ResolvedCanvas['repos'][number]['github']>; value: string | undefined; onChange: (account: string | undefined) => void }) {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  // automatic: the owner's own login where gh has it, else the account gh has active
  const auto = github.accounts.find((a) => same(a, github.owner)) ?? github.active;
  const missing = value && !github.accounts.some((a) => same(a, value));
  return (
    <div className="cfg-group">
      <h5 className="cfg-group-head">{t.config.groups.github}</h5>
      <Field label={<>{t.config.githubAccount} <Info text={t.config.githubAccountHint(github.host)} /></>}>
        <Seg
          label={t.config.githubAccount}
          options={['', ...github.accounts, ...(missing ? [value] : [])]}
          value={value ? (github.accounts.find((a) => same(a, value)) ?? value) : ''}
          name={(a) => (!a ? t.config.githubAccountAuto(auto) : a === value && missing ? t.config.githubAccountMissing(a) : a)}
          onChange={(a) => onChange(a || undefined)}
        />
      </Field>
    </div>
  );
}

/**
 * The settings of a repository, set on this machine (`RepoSettings`); those of `app` and `demo` each
 * on its own, `demo.language` as `demoLanguage` beside the repository's own `language`.
 */
type SettingKey = Exclude<keyof RepoSettings, NestedSetting> | 'run' | 'stop' | 'keep' | 'site' | 'demoLanguage';

/** The setting of `app` or `demo` that holds `k`, and its field there, if one does. */
function nestedOf(k: SettingKey): [NestedSetting, string] | undefined {
  if (k === 'demoLanguage') return ['demo', 'language'];
  if (k === 'language') return undefined;
  const n = (Object.keys(NESTED_SETTINGS) as NestedSetting[]).find((n) => (NESTED_SETTINGS[n] as readonly string[]).includes(k));
  return n && [n, k];
}

/**
 * A repository's settings for this machine, below where its agents work, in groups under a heading
 * each (branch and landing, app and checks, plans and language, demos): each shows the value that
 * applies and where it comes from; changing one sets it on this machine, "Reset"
 * takes it back to its source. Saved with the configuration; they apply at once.
 */
function RepoSettingsBlock({
  show,
  folder,
  repo,
  values,
  shareTo,
  shareDirect,
  takeover,
  onChange,
}: {
  /** The setting to scroll to and mark: the dialog was opened from a proposal for it. */
  show: ConfigFocus | undefined;
  /** A folder without git: what is about branches, landing and workspaces does not apply. */
  folder: boolean;
  repo: RepoConfig;
  values: RepoValues;
  shareTo: 'main' | 'pr';
  shareDirect: boolean;
  takeover: Takeover;
  onChange: (s: RepoSettings | undefined) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!show) return;
    setShown(show.setting ?? null);
    const h = setTimeout(() => setShown(null), 2400);
    return () => clearTimeout(h);
  }, [show]);
  useEffect(() => {
    if (shown) box.current?.querySelector(`[data-setting="${shown}"]`)?.scrollIntoView({ block: 'center' });
  }, [shown]);
  const c = t.config.settings;
  const s = repo.settings ?? {};
  const { app: _, demo: __, ...flat } = values;
  const base: Record<SettingKey, SettingValue<unknown>> = { ...flat, ...values.app, site: values.demo.site, demoLanguage: values.demo.language };
  const own = (k: SettingKey): unknown => {
    const n = nestedOf(k);
    return n ? (s[n[0]] as Record<string, unknown> | undefined)?.[n[1]] : s[k as keyof RepoSettings];
  };
  const value = <T,>(k: SettingKey) => (own(k) ?? base[k].value) as T;
  const set = (k: SettingKey, v: unknown) => {
    const next: Record<string, unknown> = { ...s };
    const n = nestedOf(k);
    const at: Record<string, unknown> = n ? { ...s[n[0]] } : next;
    const field = n?.[1] ?? k;
    if (v === undefined) delete at[field];
    else at[field] = v;
    if (n) {
      if (Object.keys(at).length) next[n[0]] = at;
      else delete next[n[0]];
    }
    onChange(Object.keys(next).length ? (next as RepoSettings) : undefined);
  };
  const lines = (k: SettingKey) => value<string[]>(k).join('\n');
  // a setting: its label with where its value comes from (and "Reset" where it is set here), its control and what to know about it
  const field = (key: string, label: string, here: boolean, from: string, reset: () => void, control: ReactNode, hint?: string) => (
    <div className={shown === key ? 'cfg-field cfg-setting flash' : 'cfg-field cfg-setting'} key={key} data-setting={key}>
      <div className="cfg-label">
        {label}
        <span className={here ? 'cfg-source here' : 'cfg-source'}>{here ? c.source.machine : from}</span>
        {here && (
          <button type="button" className="cfg-reset" title={c.resetHint} onClick={reset}>
            {c.reset}
          </button>
        )}
      </div>
      <div className="cfg-control">
        {control}
        {hint && <p className="hint">{hint}</p>}
      </div>
    </div>
  );
  const row = (k: SettingKey, label: string, control: ReactNode, hint?: string) => {
    const from = base[k].source;
    return field(k, label, own(k) !== undefined, base[k].held ? c.held : c.source[from], () => set(k, undefined), control, hint);
  };
  // the kinds of control a setting has: a line of text, a list one entry a line, a box to tick, a choice of a few
  const text = (k: SettingKey, label: string, hint: string, placeholder?: string) =>
    row(k, label, <input className="c-path" aria-label={label} placeholder={placeholder} spellCheck={false} value={value<string>(k)} onChange={(e) => set(k, e.target.value)} />, hint);
  const list = (k: SettingKey, label: string, hint: string, placeholder?: string) =>
    row(k, label, <textarea placeholder={placeholder} rows={Math.max(2, value<string[]>(k).length + 1)} spellCheck={false} aria-label={label} value={lines(k)} onChange={(e) => set(k, e.target.value.split('\n'))} />, hint);
  const check = (k: SettingKey, label: string, box: string, hint?: string) =>
    row(
      k,
      label,
      <label className="c-check">
        <input type="checkbox" checked={value<boolean>(k)} onChange={(e) => set(k, e.target.checked)} />
        {box}
      </label>,
      hint,
    );
  const choice = <T,>(k: SettingKey, label: string, options: readonly T[], name: (x: T) => string, hint: string) =>
    row(k, label, <Seg label={label} options={options} value={value<T>(k)} name={name} onChange={(x) => set(k, x)} />, hint);
  const land = value<'main' | 'pr'>('land');
  const planDocs = value<{ dir: string; exclude: string[] }>('planDocs');
  const demoLanguage = value<NarrationLanguage | null>('demoLanguage');
  const site = value<DemoSite | null>('site') ?? { title: '', url: '', deploy: '' };
  const setSite = (patch: Partial<DemoSite>) => set('site', { ...site, ...patch });
  // a repository without a site: Obeya sets one up; the fields are for another host, entered by hand
  const [manualSite, setManualSite] = useState(false);
  const siteFields = manualSite || folder || !!(site.url.trim() || site.title.trim() || site.deploy.trim());
  // a part of a setting with several fields: its label above it; a wide one takes the whole row
  const sub = (label: string, control: ReactNode, wide = false) => (
    <label className={wide ? 'wide' : undefined}>
      <span className="hint">{label}</span>
      {control}
    </label>
  );
  const siteText = (k: 'title' | 'url' | 'deploy' | 'env', label: string, placeholder?: string, wide = false) =>
    sub(label, <input className="c-path" aria-label={label} placeholder={placeholder} spellCheck={false} value={site[k] ?? ''} onChange={(e) => setSite({ [k]: e.target.value })} />, wide);
  return (
    <div className="cfg-settings" ref={box}>
      {!folder && (
        <div className="cfg-group">
          <h5 className="cfg-group-head">{t.config.groups.landing}</h5>
          {text('branch', c.branch, c.branchHint)}
          {choice('land', c.land, ['main', 'pr'] as const, (x) => c.lands[x], c.landHint)}
          {land === 'main' && check('push', c.push, c.pushLabel, c.pushHint)}
          {land === 'main' && text('upstream', c.upstream, c.upstreamHint, 'upstream/main')}
          {land === 'pr' && check('direct', c.direct, c.directLabel)}
          {land === 'pr' && check('autoMerge', c.autoMerge, c.autoMergeLabel, c.autoMergeHint)}
          {land === 'pr' && list('prNoise', c.prNoise, c.prNoiseHint)}
          {list('softPaths', c.softPaths, c.softPathsHint)}
        </div>
      )}
      <div className="cfg-group">
        <h5 className="cfg-group-head">{t.config.groups.app}</h5>
        {text('setup', c.setup, c.setupHint)}
        {list('checks', c.checks, c.checksHint)}
        {list('askBefore', c.askBefore, c.askBeforeHint, 'git push\nnpm publish')}
        {row('run', c.run, <textarea rows={Math.max(6, Math.ceil(value<string>('run').length / 70) + 1)} aria-label={c.run} placeholder={c.runPlaceholder} value={value<string>('run')} onChange={(e) => set('run', e.target.value)} />, c.runHint)}
        {text('stop', c.stop, c.stopHint, 'docker compose down')}
        {!!value<string>('stop').trim() && text('keep', c.keep, c.keepHint, 'grep -q PERSIST=1 .env')}
      </div>
      <div className="cfg-group">
        <h5 className="cfg-group-head">{t.config.groups.plans}</h5>
        {row(
          'planDocs',
          c.planDocs,
          <div className="cfg-plan">
            <input className="c-path" aria-label={c.planDir} placeholder={c.planDir} spellCheck={false} value={planDocs.dir} onChange={(e) => set('planDocs', { ...planDocs, dir: e.target.value })} />
            <input className="c-path" aria-label={c.planExclude} placeholder={c.planExclude} spellCheck={false} value={planDocs.exclude.join(', ')} onChange={(e) => set('planDocs', { ...planDocs, exclude: e.target.value.split(/,\s*/) })} />
          </div>,
          c.planDocsHint,
        )}
        {choice('language', c.language, LANGUAGES, (x) => c.languages[x], c.languageHint)}
      </div>
      <div className="cfg-group">
        <h5 className="cfg-group-head">{t.config.groups.demos}</h5>
        {choice('demoLanguage', c.demoLanguage, LANGUAGES, (x) => c.languages[x], c.demoLanguageHint)}
        {row(
          'site',
          c.site,
          <div className="cfg-sub">
            {!folder && <SiteSetupRow path={repo.path} name={repo.path.trim().split(/[\\/]/).filter(Boolean).pop() ?? ''} empty={!site.url.trim()} onSite={(made) => set('site', made)} />}
            {!siteFields ? (
              <button type="button" className="link wide site-manual" onClick={() => setManualSite(true)}>
                {c.siteManual}
              </button>
            ) : (
              <>
            {siteText('title', c.siteTitle)}
            {siteText('url', c.siteUrl, 'https://demos.example.com')}
            {siteText('deploy', c.siteDeploy, 'bunx wrangler@4 pages deploy {dir} --project-name demos', true)}
            {siteText('env', c.siteEnv, 'sites/demos/deploy.env', true)}
            {sub(
              c.siteHeaders,
              <textarea
                rows={Math.max(2, Object.keys(site.headers ?? {}).length + 1)}
                spellCheck={false}
                aria-label={c.siteHeaders}
                placeholder={'CF-Access-Client-Id: ${CF_ID}'}
                value={Object.entries(site.headers ?? {})
                  .map(([k, v]) => `${k}: ${v}`)
                  .join('\n')}
                onChange={(e) => setSite({ headers: headerLines(e.target.value) })}
              />,
              true,
            )}
            {sub(
              c.siteMaxFile,
              <input
                className="c-path"
                type="number"
                min={1}
                aria-label={c.siteMaxFile}
                placeholder="25"
                value={site.maxFile ? Math.round(site.maxFile / MIB) : ''}
                onChange={(e) => setSite({ maxFile: Number(e.target.value) > 0 ? Math.round(Number(e.target.value) * MIB) : undefined })}
              />,
            )}
            {sub(c.siteTags, <TagLines tags={site.tags} placeholder={c.siteTagsPlaceholder} label={c.siteTags} onChange={(tags) => setSite({ tags })} />, true)}
            {!folder && <TagProposal path={repo.path} current={site.tags} language={demoLanguage} onTags={(tags) => setSite({ tags })} />}
            {/* not a label: a click on its words would press the first button */}
            <div className="wide">
              <span className="hint">{c.sitePublish}</span>
              <Seg label={c.sitePublish} options={['click', 'approved'] as const} value={site.publish ?? 'click'} name={(x) => c.sitePublishes[x]} onChange={(x) => setSite({ publish: x === 'approved' ? x : undefined })} />
            </div>
              </>
            )}
          </div>,
          c.siteHint,
        )}
      </div>
      {/* the folder's settings file is written there like any other file; there is no commit or pull request to make */}
      {!folder && <ShareSettings repo={repo} values={values} branch={value<string>('branch')} shareTo={shareTo} shareDirect={shareDirect} takeover={takeover} />}
    </div>
  );
}

/**
 * "Set up a demo site …" at a repository without a site: the host chosen, Obeya creates the site
 * there (in the background, with a login in the browser maybe) and fills in its fields, which
 * "Save" then takes over. A setup that finished while the dialog was closed is taken in when it
 * opens again.
 */
function SiteSetupRow({ path, name, empty, onSite }: { path: string; name: string; empty: boolean; onSite: (site: DemoSite) => void }) {
  const [open, setOpen] = useState(false);
  // in the order of the personal site's hosts: GitHub first
  const [host, setHost] = useState<'cloudflare' | 'github'>('github');
  const [accounts, setAccounts] = useState<string[]>([]);
  const [way, setWay] = useState<CloudflareWay | null>(null);
  const [job, setJob] = useState<SiteSetupJob | null>(null);
  const [done, setDone] = useState(false);
  const { status, act } = useAct();
  const c = t.config.settings;
  const take = (j: SiteSetupJob | null) => {
    setJob(j);
    if (j && !j.running && j.site) {
      onSite(j.site);
      setDone(true);
      setOpen(false);
      void api.repoSiteTaken(path).catch(console.error);
    }
  };
  useEffect(() => {
    if (path.trim()) api.repoSiteSetup(path).then((r) => take(r.job), console.error);
  }, [path]);
  useEffect(() => {
    if (open) api.personalSite().then((v) => setAccounts(v.cloudflareAccounts), console.error);
  }, [open]);
  const chosen: CloudflareWay = way ?? { account: accounts[0] ?? '', token: '', accountId: '' };
  const running = !!job?.running;
  usePoll(running, () => api.repoSiteSetup(path).then((r) => take(r.job)), 1000);
  if (done) return <p className="hint wide">{c.siteSetupDone}</p>;
  if (!empty && !running) return null;
  return (
    <div className="wide site-setup">
      {!open && !running ? (
        <button type="button" className="btn small" title={c.siteSetupHint} onClick={() => setOpen(true)}>
          {c.siteSetup}
        </button>
      ) : (
        <>
          <p className="hint">{c.siteSetupHint}</p>
          <Seg label={c.siteSetup} options={['github', 'cloudflare'] as const} value={host} name={(h) => c.siteSetupHosts[h]} onChange={setHost} disabled={running} />
          <p className="hint">{c.siteSetupNotes[host]}</p>
          {host === 'cloudflare' && <CloudflareAccount accounts={accounts} way={chosen} onChange={setWay} disabled={running} />}
          <button
            type="button"
            className="btn small primary"
            disabled={running}
            onClick={() => act(async () => take((await api.setUpRepoSite(path, host, name, host === 'cloudflare' ? cloudflareHow(chosen) : {})).job))}
          >
            {running ? c.siteSetupRunning : c.siteSetupGo}
          </button>
          {running && job!.lines.length > 0 && <p className="hint c-install">{job!.lines.at(-1)}</p>}
        </>
      )}
      {job?.error && !running && (
        <p className="p-error">
          {c.siteSetupFailed} {job.error}
        </p>
      )}
      {status && <p className="p-error">{status}</p>}
    </div>
  );
}

/** Whether the repository has settings for everyone (`.obeya/settings.json`): then it is set up. */
const fromRepository = (v: RepoValues) => SHARED_FIELDS.some((k) => (isNested(k) ? Object.values(v[k]).some((f) => f.source === 'repository') : v[k].source === 'repository'));

const MIB = 1024 * 1024;

/**
 * The site's vocabulary of tags, a dimension per line (`Area: Billing, Reports`): the text stays as
 * typed while the owner writes (a trailing comma, an empty line), and what it says goes to the setting.
 */
function TagLines({ tags, placeholder, label, onChange }: { tags: PageTags | undefined; placeholder: string; label: string; onChange: (tags: PageTags | undefined) => void }) {
  const [text, setText] = useState(() => tagLines(tags));
  // the setting changed elsewhere (another machine's file, a reset): its lines, unless they say the same
  useEffect(() => {
    if (JSON.stringify(parseTagLines(text)) !== JSON.stringify(tags)) setText(tagLines(tags));
  }, [JSON.stringify(tags)]);
  return (
    <textarea
      rows={Math.max(2, text.split('\n').length + 1)}
      spellCheck={false}
      aria-label={label}
      placeholder={placeholder}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parseTagLines(e.target.value));
      }}
    />
  );
}

/**
 * "Have an agent propose the tags" under the site's tags: a read-only agent reads the
 * repository and its cards with their demos and proposes a vocabulary, which goes into the field
 * for the owner to change and save; the tags before can be had back. Offered where the repository
 * runs on a canvas; a proposal that finished while the dialog was closed is taken in when it opens again.
 */
function TagProposal({ path, current, language, onTags }: { path: string; current: PageTags | undefined; language: NarrationLanguage | null; onTags: (tags: PageTags | undefined) => void }) {
  const [job, setJob] = useState<TagProposalJob | null>(null);
  const [available, setAvailable] = useState(false);
  const [taken, setTaken] = useState<{ why: string; before: PageTags | undefined } | null>(null);
  const { status, act } = useAct();
  const c = t.config.settings;
  // the poll outlives renders: the field as it is now, and the draft to set
  const now = useRef({ current, onTags });
  now.current = { current, onTags };
  const take = (j: TagProposalJob | null) => {
    setJob(j);
    if (!j || j.running) return;
    if (j.tags) {
      setTaken({ why: j.why ?? '', before: now.current.current });
      now.current.onTags(j.tags);
    }
    void api.tagProposalTaken(path).catch(console.error);
  };
  const poll = () =>
    api.tagProposal(path).then((r) => {
      setAvailable(r.available);
      take(r.job);
    }, console.error);
  useEffect(() => {
    if (path.trim()) void poll();
  }, [path]);
  const running = !!job?.running;
  usePoll(running, poll, 2000);
  if (!available && !running) return null;
  return (
    <div className="wide tag-propose">
      <button
        type="button"
        className="btn small"
        title={c.siteTagsProposeHint}
        disabled={running}
        onClick={() => {
          setTaken(null);
          void act(async () => take((await api.proposeTags(path, current, language)).job));
        }}
      >
        {running ? c.siteTagsProposing : c.siteTagsPropose}
      </button>
      {running && <p className="hint">{c.siteTagsProposeHint}</p>}
      {taken && (
        <p className="hint">
          {c.siteTagsProposed} {taken.why}{' '}
          {taken.before && (
            <button
              type="button"
              className="link"
              onClick={() => {
                onTags(taken.before);
                setTaken(null);
              }}
            >
              {c.siteTagsBefore}
            </button>
          )}
        </p>
      )}
      {job?.error && !running && (
        <p className="p-error">
          {c.siteTagsProposeFailed} {job.error}
        </p>
      )}
      {status && <p className="p-error">{status}</p>}
    </div>
  );
}

/** The headers of `Name: value` lines; none for lines without a name. */
function headerLines(text: string): Record<string, string> | undefined {
  const pairs = text
    .split('\n')
    .map((l) => l.match(/^([^:]+):\s*(.*)$/))
    .filter((m): m is RegExpMatchArray => !!m && !!m[1]!.trim())
    .map((m) => [m[1]!.trim(), m[2]!] as const);
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}

/** The repository's `.obeya/settings.json` as the dialog shows it: what the file holds now (`values` from the repository) with this machine's settings in front, but the main branch. */
function sharedPreview(repo: RepoConfig, values: RepoValues): Record<string, unknown> {
  const file: Record<string, unknown> = {};
  for (const k of SHARED_FIELDS) {
    if (isNested(k)) {
      const fields = Object.entries(values[k] as Record<string, SettingValue<unknown>>).filter(([, f]) => f.source === 'repository');
      if (fields.length) file[k] = Object.fromEntries(fields.map(([f, v]) => [f, v.value]));
    } else if (values[k].source === 'repository') file[k] = values[k].value;
  }
  const { branch: _, ...mine } = repo.settings ?? {};
  const merged = layerSettings<Record<string, unknown>>(file, mine as Record<string, unknown>) ?? {};
  return Object.fromEntries(SHARED_FIELDS.filter((k) => merged[k] !== undefined).map((k) => [k, merged[k]]));
}

/** What "Take over into the repository for everyone" did, by repository, until the dialog opens again: the reload after it mounts the settings afresh. */
const sharedDone = new Map<string, SettingsShared>();

/**
 * "Take over into the repository for everyone" under a repository's settings: this machine's values (but
 * the main branch) go into its `.obeya/settings.json`, so that everyone who clones it gets them.
 * It first shows the file as it would be and where it goes (a commit on the main branch, or a pull
 * request), then does it at the owner's word. Only for the configuration as saved.
 */
function ShareSettings({ repo, values, branch, shareTo, shareDirect, takeover }: { repo: RepoConfig; values: RepoValues; branch: string; shareTo: 'main' | 'pr'; shareDirect: boolean; takeover: Takeover }) {
  const c = t.config.settings.share;
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<SettingsShared | null>(() => sharedDone.get(repo.path) ?? null);
  const { status: error, busy, act } = useAct({ detail: ['settingsShare'] });
  const { branch: _, ...mine } = repo.settings ?? {};
  const count = Object.keys(mine).length + (mine.demo ? Object.keys(mine.demo).length - 1 : 0);
  const { saved, can, ready, onReload } = takeover;
  const go = (direct = false) =>
    act(async () => {
      // what is taken over is what is saved: the dialog's changes are saved first (why not, its status line says)
      if (!(await ready())) return;
      const r = await api.shareSettings(repo.path, direct);
      setDone(r);
      setConfirming(false);
      if (!('pr' in r)) {
        sharedDone.set(repo.path, r);
        await onReload();
      }
    });
  return (
    <div className="cfg-field cfg-setting cfg-share-settings">
      <div className="cfg-label">{c.label}</div>
      <div className="cfg-control">
        {done && !confirming && 'committed' in done && <p className="hint ok">{c.committed(done.branch, done.committed.slice(0, 7))}</p>}
        {done && !confirming && 'unchanged' in done && <p className="hint ok">{c.unchanged(done.branch)}</p>}
        {done && !confirming && 'pr' in done && (
          <p className="hint ok">
            {c.opened}{' '}
            <a href={done.pr} target="_blank" rel="noreferrer">
              {done.pr}
            </a>
            {c.openedAfter}
          </p>
        )}
        {!done && !count && <p className="hint">{c.none}</p>}
        {count > 0 && !confirming && (
          <>
            <button type="button" className="btn small" disabled={!can} onClick={() => setConfirming(true)}>
              {c.button(count)}
            </button>
            <p className="hint">{can ? `${c.hint}${repo.settings?.branch ? ` ${c.hintBranch}` : ''}` : c.saveFirst}</p>
          </>
        )}
        {confirming && (
          <div className="cfg-share-confirm">
            {!saved && <p className="hint">{c.savesFirst}</p>}
            <p className="hint">{shareTo === 'main' ? c.toMain(branch) : shareDirect ? c.toPrOrDirect(branch) : c.toPr(branch)}</p>
            <pre className="c-json">
              <span className="hint">.obeya/settings.json</span>
              {'\n'}
              {JSON.stringify(sharedPreview(repo, values), null, 2)}
            </pre>
            <div className="cfg-share-actions">
              <button type="button" className="btn primary small" disabled={busy} onClick={() => go()}>
                {shareTo === 'main' ? c.commit : c.openPr}
              </button>
              {shareTo === 'pr' && shareDirect && (
                <button type="button" className="btn small" disabled={busy} onClick={() => go(true)}>
                  {c.pushDirect(branch)}
                </button>
              )}
              <button type="button" className="btn small" disabled={busy} onClick={() => setConfirming(false)}>
                {t.cancel}
              </button>
            </div>
          </div>
        )}
        {error && <p className="hint warn">{error}</p>}
      </div>
    </div>
  );
}

/** A slot count as typed: empty is none set (as many as there are clones, any number in worktrees), 0 takes no new cards. */
function slotsOf(value: string): number | undefined {
  return value.trim() === '' || !Number.isFinite(Number(value)) ? undefined : Math.max(0, Math.round(Number(value)));
}

/**
 * What deleting a canvas takes with it, as the server counts it now, and "Delete <name>" beside
 * "Cancel"; while an agent works on it, the cards at work instead, with a button that pauses them.
 * Read again every few seconds while open, so the button comes once the agents are done.
 */
function DeletePanel({ id, name, repos, othersChanged, onDelete, onCancel }: { id: string; name: string; repos: number; othersChanged: boolean; onDelete: () => Promise<void>; onCancel: () => void }) {
  const d = t.config.deletion;
  const [facts, setFacts] = useState<CanvasDeletion | null>(null);
  const { status, busy, act, failed } = useAct();
  const [pausing, setPausing] = useState(false);
  // once none is at work, a pause asked for is over: one that starts later gets the button again
  const idle = facts !== null && facts.running.length === 0;
  useEffect(() => {
    if (idle) setPausing(false);
  }, [idle]);
  const look = () => api.canvasDeletion(id).then(setFacts);
  useEffect(() => void look().catch(failed), [id]);
  usePoll(true, look, 2000);
  if (!facts) return <div className="cfg-delete">{status ? <p className="hint err">{status}</p> : <p className="hint">{d.counting(name)}</p>}</div>;
  const actions = (main?: ReactNode) => (
    <div className="cfg-delete-actions">
      {main}
      <button className="btn" disabled={busy} onClick={onCancel}>
        {main ? d.cancel : d.close}
      </button>
    </div>
  );
  if (facts.last)
    return (
      <div className="cfg-delete busy" role="region" aria-label={d.ask(name)}>
        <p>{d.last(name)}</p>
        {actions()}
      </div>
    );
  const cards = facts.running.filter((x) => !x.lookUp).length;
  if (facts.running.length)
    return (
      <div className="cfg-delete busy" role="region" aria-label={d.ask(name)}>
        <p>
          <b>{d.atWork(name)}</b>
        </p>
        <ul>
          {facts.running.map((x) => (
            <li key={x.id}>
              {x.lookUp ? x.title : <a href={`${canvasPath(id)}/card/${x.short ?? x.id}`}>{x.title}</a>}
              {(x.lookUp || x.statusLine) && <span className="hint"> · {x.lookUp ? d.lookingUp : x.statusLine}</span>}
            </li>
          ))}
        </ul>
        <p className="hint">{pausing ? d.pausing : d.atWorkHint}</p>
        {status && <p className="hint err">{status}</p>}
        {actions(
          // a look-up in the sheet has no pause: it is waited for
          !pausing && cards > 0 && (
            <button className="btn" disabled={busy} onClick={() => void act(() => api.pauseAgents(id)).then((ok) => ok && setPausing(true))}>
              {d.pause(cards)}
            </button>
          ),
        )}
      </div>
    );
  return (
    <div className="cfg-delete" role="region" aria-label={d.ask(name)}>
      <p>
        <b>{d.ask(name)}</b> {d.cards(facts.cards, facts.archived)} {facts.unlanded > 0 && <span className="warn">{d.unlanded(facts.unlanded)} </span>}
        {facts.prs > 0 && <span className="warn">{d.prs(facts.prs)} </span>}
        {d.repoStays(repos)} {facts.folder && d.folderStays}
      </p>
      {othersChanged && <p className="hint">{d.othersStay}</p>}
      {status && <p className="hint err">{status}</p>}
      {actions(
        <button
          className="btn destructive"
          disabled={busy}
          onClick={() =>
            // refused (an agent started meanwhile, say): the panel reads again what holds the canvas
            void act(onDelete).then((ok) => void (ok || look().catch(() => {})))
          }
        >
          {d.delete(name)}
        </button>,
      )}
    </div>
  );
}

/**
 * Removes an entry of the configuration (a canvas, a repository, a host): a waste bin, so that it
 * does not pass for the dialog's close button, shown while the pointer or focus is on its entry.
 */
function RemoveButton({ label, onClick, pressed }: { label: string; onClick: () => void; /** It opens a panel, open now or not. */ pressed?: boolean }) {
  return (
    <button className={pressed ? 'c-del c-remove on' : 'c-del c-remove'} title={label} aria-label={label} aria-expanded={pressed} onClick={onClick}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10.5 11v5.5M13.5 11v5.5" />
      </svg>
    </button>
  );
}

/** The machines over SSH a repository's workers also run on: a table, one row each. */
function Hosts({ hosts, onChange }: { hosts: HostConfig[]; onChange: (hosts: HostConfig[]) => void }) {
  const set = (i: number, h: HostConfig | null) => onChange(h ? hosts.map((x, k) => (k === i ? h : x)) : hosts.filter((_, k) => k !== i));
  return (
    <div className="cfg-hosts">
      {hosts.length > 0 && (
        <div className="cfg-host-rows">
          {hosts.map((h, i) => (
            <div key={i} className="cfg-host">
              <input aria-label={t.config.hostName} value={h.name} placeholder={t.config.hostName} spellCheck={false} onChange={(e) => set(i, { ...h, name: e.target.value })} />
              <input className="c-path" aria-label={t.config.hostSsh} value={h.ssh} placeholder={t.config.hostSsh} spellCheck={false} onChange={(e) => set(i, { ...h, ssh: e.target.value })} />
              <input className="c-path" aria-label={t.config.hostRoot} value={h.root} placeholder={t.config.hostRoot} spellCheck={false} onChange={(e) => set(i, { ...h, root: e.target.value })} />
              <label className="cfg-host-clones">
                <span className="hint">{t.config.hostClones}</span>
                <input type="number" min={0} max={20} value={h.clones} onChange={(e) => set(i, { ...h, clones: Number(e.target.value) || 0 })} />
              </label>
              <label className="cfg-host-clones cfg-has-info">
                <span className="hint">
                  {t.config.hostSlots} <Info text={t.config.slotsHint} />
                </span>
                <input
                  type="number"
                  min={0}
                  max={20}
                  aria-label={t.config.hostSlots}
                  placeholder={t.config.slotsAll}
                  value={h.slots ?? ''}
                  onChange={(e) => {
                    const { slots: _, ...rest } = h;
                    const slots = slotsOf(e.target.value);
                    set(i, slots === undefined ? rest : { ...rest, slots });
                  }}
                />
              </label>
              <RemoveButton label={t.config.removeHost} onClick={() => set(i, null)} />
            </div>
          ))}
        </div>
      )}
      <button className="btn small" onClick={() => onChange([...hosts, { name: '', ssh: '', root: '', clones: 2 }])}>
        {t.config.addHost}
      </button>
    </div>
  );
}

// problems whose detail says what to fix, in the repository's settings rather than here, or why something did not start
const DETAILED: ConfigProblem['code'][] = ['demoSite', 'adapterGone', 'repoSettings', 'hostName', ...START_FAILED];

/**
 * A problem of the configuration: what is wrong, the technical detail folded away where it says
 * what to fix, and a button that has the Coordinator create a task that fixes it (with the detail, which it reads).
 * What did not start as saved tries again with "Try again", where `retried` is given (called after it).
 */
export function Problem({ problem, where, ask, retried }: { problem: ConfigProblem; where: string; ask?: (text: string) => void; retried?: () => void }) {
  const [asked, setAsked] = useState(false);
  const { status: error, busy: retrying, act } = useAct();
  const text = t.config.problem[problem.code];
  const retry = () =>
    act(async () => {
      await api.retryStart();
      retried?.();
    });
  return (
    <div className="p-error c-problem">
      {text}
      {DETAILED.includes(problem.code) && (
        <details>
          <summary>{t.config.details}</summary>
          <code>{problem.detail}</code>
        </details>
      )}
      {retried && START_FAILED.includes(problem.code) && (
        <button className="btn small" disabled={retrying} onClick={() => void retry()}>
          {t.config.retry}
        </button>
      )}
      {error && <p>{error}</p>}
      {/* commands to trust are the owner's to look at, not a task's to fix */}
      {ask && problem.code !== 'untrusted' && (
        <button
          className="btn small"
          disabled={asked}
          onClick={() => {
            setAsked(true);
            ask(t.config.fixRequest(where, text, problem.detail));
          }}
        >
          {t.config.askFix}
        </button>
      )}
    </div>
  );
}

/**
 * The commands of a repository that wait for the owner's trust (problem `untrusted`): each group
 * with what it does, its lines as last trusted against those on the main branch now and the files it
 * brings that changed (scripts, the Claude Code configuration), each on its own, and the button that trusts them; the dialog checks again after it.
 */
function TrustCommands({ path, trust, onDone }: { path: string; trust: RepoTrust; onDone: () => void }) {
  const { status: error, busy, act } = useAct();
  const c = t.config.trust;
  const go = () =>
    act(async () => {
      await api.trustCommands(path, trust);
      onDone();
    });
  return (
    <div className="c-trust">
      {trust.held.map((g) => (
        <div key={g} className="c-trust-group">
          <p className="hint">{c[g]}</p>
          {g !== 'claude' && <TextDiff before={commandLines(trust.before, g)} after={commandLines(trust.now, g)} />}
          {changedFiles(trust, g).map(({ file, was, now }) => (
            <TrustFile key={file} file={file} was={was?.text} now={now?.text} />
          ))}
          {g === 'claude' && blankOnly(trust).length > 0 && <p className="hint">{c.blankOnly(blankOnly(trust).join(', '))}</p>}
        </div>
      ))}
      <button className="btn small" disabled={busy} onClick={go}>
        {c.trust}
      </button>
      {error && <p className="p-error">{error}</p>}
    </div>
  );
}

/** A file whose diff shows more lines than this is folded to its name: in full it would push the button and the settings below it out of reach. */
const LONG_DIFF = 40;

/**
 * A file that waits for trust with the commands it belongs to: its text as last trusted (`was`)
 * against now, behind its name where that shows many lines. A small change in a long file is not
 * folded: the owner sees what they trust.
 */
export function TrustFile({ file, was, now }: { file: string; was?: string; now?: string }) {
  const [before, after] = [was?.split('\n') ?? [], now?.split('\n') ?? []];
  const { shown, changed } = useMemo(() => diffLength(before, after), [was, now]);
  const long = shown > LONG_DIFF;
  const [unfolded, setUnfolded] = useState(false);
  // only a file with a row to unfold it is ever folded, also once its text changed while the dialog is open
  const open = !long || unfolded;
  const name = (
    <>
      <span className="d-name">{file}</span>
      {was === undefined ? <span className="hint">{t.diff.status.added}</span> : now === undefined && <span className="hint">{t.diff.status.deleted}</span>}
    </>
  );
  return (
    <div className="c-trust-file">
      {long ? (
        <button className="c-trust-fold" aria-expanded={open} onClick={() => setUnfolded(!open)}>
          <span className="arrow" aria-hidden="true" />
          {name}
          <span className="hint">{was === undefined || now === undefined ? t.config.trust.lines(changed) : t.config.trust.changed(changed)}</span>
          <span className="c-trust-show">{open ? t.config.trust.hide : t.config.trust.show}</span>
        </button>
      ) : (
        name
      )}
      {open && <TextDiff before={before} after={after} />}
    </div>
  );
}

/** The files of the Claude Code configuration whose change the diff cannot show: other contents, the same text but for space at its start or end. */
const blankOnly = (trust: RepoTrust) =>
  Object.entries(trust.now.claude ?? {}).flatMap(([file, f]) => {
    const was = trust.before?.claude?.[file];
    return was && was.id !== f.id && was.text === f.text ? [file] : [];
  });

/**
 * Creates the card that writes the repository's settings for everyone, and opens it on its canvas;
 * the dialog's changes are saved first, so the canvas runs with the repository on it.
 */
function AdapterSetup({ canvas, repo, takeover }: { canvas: string; repo: string; takeover: Takeover }) {
  const { status: error, busy, act } = useAct();
  const { saved, can, ready } = takeover;
  const go = () =>
    act(async () => {
      if (!(await ready())) return;
      const card = await api.adapterSetup(canvas, repo);
      // the canvas loads with the card open, as after a restart
      keep(sessionStorage, canvas, { at: Date.now(), card: card.id, scroll: [], drafts: [] });
      location.assign(canvasPath(canvas));
    });
  return (
    <div className="c-row">
      <span className="hint">
        {t.config.adapterSetupHint}
        {!saved && <> {can ? t.config.adapterSetupSaves : t.config.adapterSetupSaveFirst}</>}
      </span>
      <button className="btn small" disabled={busy || !can} onClick={go}>
        {t.config.adapterSetup}
      </button>
      {error && <p className="p-error">{error}</p>}
    </div>
  );
}

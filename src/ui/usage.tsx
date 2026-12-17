// The plans' usage limits in the bar: every limit of each plan with a login as a thin meter, one
// above the other in the list's order, in the grade the usage endpoint gives it, without labels or
// numbers, beside the harness's name once the bar shows two. A tick on each meter marks how much of
// its window has gone by: green while the usage stays at or under it, red once it runs ahead. A
// click (a tap on the phone) lists every limit of every plan with how much of it is used, when it
// starts anew and how long until then (or that it starts with the first use), for a budget how many
// dollars of it are spent, and where the numbers come from; under it, until the owner confirms it once, a line that explains the tick.
// Where the top bar runs short of room, it drops the plans' names first and then shows each plan as
// one upright column, its tightest limit's (src/ui/barFit.ts, styles.css): both faces are drawn, the
// bar's step picks one.

import { useEffect, useRef, useState } from 'react';
import type { PlanUsage, Usage, UsageLimit } from '../core/types';
import { useKnown } from './stored';
import { clock, countdown, money, snoozeWhen, t } from './strings';
import { useMenuClose } from './menu';

/** Set once the owner confirmed the line that explains the tick: it shows no more. */
const PACE_KNOWN = 'obeya-usage-pace-known';

/** How much of a limit's window has gone by at `now`, 0–100; none for a window of unknown length or reset. */
export function elapsed(l: UsageLimit, now: number): number | undefined {
  const length = (l.windowMinutes ?? 0) * 60_000;
  if (!length || !l.resetsAt) return undefined;
  const left = Date.parse(l.resetsAt) - now;
  if (Number.isNaN(left)) return undefined;
  return Math.min(100, Math.max(0, 100 - (left / length) * 100));
}

/** The time, anew every half minute, for the marks and countdowns that move with it. */
function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** A limit as the list names it. */
export function limitName(l: UsageLimit): string {
  if (l.kind === 'budget') return t.usage.budget(l.scope);
  if (l.scope) return t.usage.scoped(l.scope);
  return t.usage.kinds[l.kind] ?? t.usage.groups[l.group] ?? l.kind;
}

const GRADES: Record<string, number> = { warning: 1, critical: 2 };

/** How close a limit is to running out: critical before warning, then one whose use runs ahead of its tick, then the fullest. */
function pressure(l: UsageLimit, now: number): number {
  const gone = elapsed(l, now);
  return (GRADES[l.severity] ?? 0) * 1000 + (gone !== undefined && l.percent > gone ? 500 : 0) + Math.min(100, Math.max(0, l.percent));
}

/** The limit of a plan closest to running out, which its column in a narrow bar shows. */
export function tightest(limits: UsageLimit[], now: number): UsageLimit {
  return limits.reduce((a, b) => (pressure(b, now) > pressure(a, now) ? b : a));
}

/** A plan as one upright column, for a bar too narrow for its meters: its tightest limit, the tick across it. */
function Column({ limits, now }: { limits: UsageLimit[]; now: number }) {
  const limit = tightest(limits, now);
  const gone = elapsed(limit, now);
  return (
    <span className={`col ${limit.severity}`} aria-hidden>
      <i style={{ height: `${Math.min(100, Math.max(0, limit.percent))}%` }} />
      {gone !== undefined && <b className={`pace ${limit.percent > gone ? 'ahead' : 'behind'}`} style={{ bottom: `${gone}%` }} />}
    </span>
  );
}

const percent = (n: number) => `${Math.round(n)} %`;

function Meter({ limit, now }: { limit: UsageLimit; now: number }) {
  const gone = elapsed(limit, now);
  return (
    <span className={`meter ${limit.severity}`} aria-hidden>
      <i style={{ width: `${Math.min(100, Math.max(0, limit.percent))}%` }} />
      {gone !== undefined && <b className={`pace ${limit.percent > gone ? 'ahead' : 'behind'}`} style={{ left: `${gone}%` }} />}
    </span>
  );
}

export function UsagePill({ usage }: { usage: Usage }) {
  // open by a click (a tap) until one elsewhere or Escape
  const [open, setOpen] = useState(false);
  const now = useNow();
  const [paceKnown, knowPace] = useKnown(PACE_KNOWN);
  const ref = useRef<HTMLDivElement>(null);
  useMenuClose(open, ref, () => setOpen(false), true);
  const plans = usage.plans.filter((p) => p.limits.length);
  if (!plans.length) return null;
  // the bar names a plan only beside another; the list names each
  const named = plans.length > 1;
  return (
    <div ref={ref} className={['pill usage', open && 'open'].filter(Boolean).join(' ')} id="usage">
      <button className="face" aria-expanded={open} aria-label={t.usage.title} onClick={() => setOpen(!open)}>
        {plans.map((p) => (
          <span key={p.harness} className="plan">
            {named && <span className="harness">{t.usage.short[p.harness]}</span>}
            <span className="stack">
              {p.limits.map((l, i) => (
                <Meter key={i} limit={l} now={now} />
              ))}
            </span>
          </span>
        ))}
        <span className="cols">
          {plans.map((p) => (
            <Column key={p.harness} limits={p.limits} now={now} />
          ))}
        </span>
      </button>
      <div className="tip" role="tooltip">
        {plans.map((p) => (
          <PlanList key={p.harness} plan={p} now={now} />
        ))}
        {!paceKnown && plans.some((p) => p.limits.some((l) => elapsed(l, now) !== undefined)) && (
          <p className="hint pace-key">
            {t.usage.pace}{' '}
            <button
              className="link"
              onClick={knowPace}
            >
              {t.gotIt}
            </button>
          </p>
        )}
      </div>
    </div>
  );
}

/** One plan's limits in the list, under its name. */
function PlanList({ plan, now }: { plan: PlanUsage; now: number }) {
  return (
    <>
      <p>
        <b>{t.usage.plans[plan.harness]}</b>
      </p>
      <ul className="usage-list">
        {plan.limits.map((l, i) => (
          <li key={i} className={l.severity}>
            <span className="name">{limitName(l)}</span>
            <Meter limit={l} now={now} />
            <b>{percent(l.percent)}</b>
            {l.resetsAt ? (
              <span className="hint when">
                {l.dollars && `${t.usage.spent(money(l.dollars.spent), money(l.dollars.limit))} · `}
                {t.usage.resets(snoozeWhen(l.resetsAt))}
                {Date.parse(l.resetsAt) > now && ` · ${t.usage.left(countdown(Date.parse(l.resetsAt) - now))}`}
              </span>
            ) : (
              // a window nothing has been used of has no reset yet: it begins with the first use
              (l.dollars && <span className="hint when">{t.usage.spent(money(l.dollars.spent), money(l.dollars.limit))}</span>) ||
              (l.percent === 0 && <span className="hint when">{t.usage.unstarted}</span>)
            )}
          </li>
        ))}
      </ul>
      <p className="hint">{t.usage.source(t.harnesses[plan.harness], clock(plan.at))}</p>
    </>
  );
}

// HTTP and WebSocket for the UI: one API per canvas under /api/c/<canvas>/. The routes stand below
// by area, each area a function; the pages' WebSockets are pages.ts's, the owner's words said.ts's.

import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { ENTRY_KINDS, type CardAction, type CardPatch, type EntryKind, type NewCard, type PageTags, type SpotInput, type TalkRef, MAX_FILE_BYTES } from '../core/types';
import { HARNESSES } from '../core/agents';
import index from '../ui/index.html';
import { type Gate, guarded, LOCAL_HOSTS, refusal } from './access';
import { BadRequest } from './board';
import { isTalkRef } from './sheet';
import { type Dropped, findDropped, localImage } from './files';
import type { CanvasRuntime } from './canvas';
import { SiteSetup } from './site-setup';
import { isField } from './commands';
import type { Config } from './config';
import type { DemoSettingsDialog } from './demo-settings';
import { serveAnswerFile, serveCardFile, serveDemoFile, serveMockFrame, servePdf } from './serve-files';
import { type NarrationHost, parseClipRequest, parseHearRequest } from './narration';
import type { Restarter } from './self-update';
import type { Transcriber } from './voice';
import { Arrived, focusOf, heard, listens, transcribe, unheard } from './said';
import { CloudError } from './voice-cloud';
import type { MachineSetup } from './machine';
import type { VoiceSetup } from './voice-setup';
import { AppUpdates, HandOver } from './app-update';
import type { SourceUpdates } from './source-update';
import { Store } from './db';
import type { App } from './app-reach';
import { Access } from './remote';
import { Push } from './push';
import { Pages, type Served, type Socket } from './pages';
import { worker } from '../ui/sw';
import icon180 from '../ui/logo/apple-touch-icon.png' with { type: 'file' };
import icon512 from '../ui/logo/icon-512.png' with { type: 'file' };
import { servePdfjs } from './pdfjs';
import { serveVad } from './vad';
import { type ConverseDeps, Conversations } from './converse';
import { type ConverseSignal, VAD_BASE } from '../core/converse';
import { Tailscale } from './tailscale';
import { agentsView, languageView, ownerLanguage, saveAgents, saveLanguage, saveSwitch, saveTheme, saveWithoutSandbox, switchView, themeView } from './settings';
import { proposeTags, TagProposals } from './tag-proposal';
import { parseTagLines, tagLines } from '../core/page-tags';
import { expandHome, readDemoSettings } from '../../plugin/skills/demo/lib/settings.ts';
import type { UsageMeters } from './usage';
import type { Harnesses } from './harnesses';
import { installOutsideSkill, outsideSkillView } from './outside-skill';
import type { HarnessLimits } from './limits';
import { VERSION } from './resources';
import { footerOf } from './wish';
import { serving } from './owner';
import type { Stalls } from './stalls';

type Req = Request & { params: Record<string, string> };

/** How long `/api/waiting-count` holds an answer that would bring nothing new, well within the server's idle timeout. */
const WAITING_COUNT_HOLD_MS = 50_000;
/** The most archived cards a page of the archive brings: about a screen's worth, a few times over. */
const ARCHIVE_PAGE_MAX = 200;
const notFound = () => new Response('Not found', { status: 404 });
/** Pushes go to a paired device: the machine Obeya runs on gets none. */
const onlyDevices = () => Response.json({ code: 'onlyDevices', error: 'only a paired device gets pushes' }, { status: 403 });
const onlyHere = () => Response.json({ code: 'onlyHere', error: 'only on the machine Obeya runs on' }, { status: 403 });

/** `?replyTo=` of a recording: a card's event (`7`), or a message of the sheet (`12.answer`). */
function replyParam(p: string | null): number | TalkRef | undefined {
  const m = p?.match(/^(\d+)(?:\.(said|reply|answer))?$/);
  if (!m) return;
  return m[2] ? { talk: Number(m[1]), part: m[2] as TalkRef['part'] } : Number(m[1]) || undefined;
}

/**
 * A narration route, which takes JSON only (a page elsewhere cannot send it without asking first):
 * 415 for another body, 400 for one `parse` refuses, else what `run` answers to the request.
 */
function jsonRoute<T>(parse: (input: unknown) => T | string, run: (request: T, req: Request, srv: Bun.Server<unknown>) => Promise<Response>) {
  return async (req: Request, srv: Bun.Server<unknown>) => {
    if (!req.headers.get('content-type')?.startsWith('application/json')) return Response.json({ code: 'invalid', error: 'JSON only' }, { status: 415 });
    const request = parse(await req.json().catch(() => null));
    if (typeof request === 'string') return Response.json({ code: 'invalid', error: request }, { status: 400 });
    return run(request, req, srv);
  };
}

/**
 * A demo's narration clip, in the voice Obeya holds loaded across renders (narration.ts). It writes a
 * file, so only as JSON. `remote`: for a render on another machine, whose clip comes back in the
 * reply and is written nowhere here.
 */
const clipRoute = (narration: NarrationHost, remote = false) =>
  jsonRoute(parseClipRequest, async (request, req, srv) => {
    if (remote && !request.inline) return Response.json({ code: 'invalid', error: 'inline must be true from another machine' }, { status: 400 });
    // the clip waits its turn behind other renders' clips, maybe behind loading the model
    srv.timeout(req, 0);
    const reply = await narration.clip(request);
    if (!request.inline || !('ok' in reply)) return Response.json(reply);
    const file = Bun.file(request.out);
    const wav = Buffer.from(await file.arrayBuffer()).toString('base64');
    await file.delete();
    return Response.json({ ...reply, wav });
  });

/** A render's clip heard back for the times of its words (narration.ts), the WAV in the request. */
const hearRoute = (narration: NarrationHost) =>
  jsonRoute(parseHearRequest, async (request, req, srv) => {
    // the recognition may load its model first
    srv.timeout(req, 0);
    return Response.json(await narration.hear(request.wav, request.language));
  });

/**
 * What a worker on another machine reaches through the port forwarded to it (design: Hosts): the
 * narration clips, and hearing them back, and nothing else of Obeya's, as whoever is on that
 * machine reaches the port too.
 */
export function serveNarration(narration: NarrationHost) {
  const routes: Record<string, (req: Request, srv: Bun.Server<unknown>) => Promise<Response>> = {
    '/api/narration/clip': clipRoute(narration, true),
    '/api/narration/hear': hearRoute(narration),
  };
  return Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 120,
    fetch: (req, srv) => {
      const route = req.method === 'POST' ? routes[new URL(req.url).pathname] : undefined;
      return refusal(req, LOCAL_HOSTS) ?? (route ? route(req, srv) : notFound());
    },
  });
}

/** What a server serves besides its canvases; all but the transcriber may be absent, in tests. */
export interface ServeDeps {
  /** What turns the owner's recordings into words. */
  transcriber: Transcriber;
  /** What the conversation mode hears and speaks with; without it there is none. */
  converse?: Pick<ConverseDeps, 'transcriber' | 'speaker'>;
  /** What voice in needs on this machine, for the settings sheet. */
  voiceSetup?: VoiceSetup;
  /** Bun's hot reloading of the page, for `--dev`. */
  development?: boolean;
  config?: Config;
  demoSettings?: DemoSettingsDialog;
  restarter?: Restarter;
  narration?: NarrationHost;
  machine?: MachineSetup;
  /** Stops Obeya as Ctrl-C does: once the workers paused, a second time at once. */
  stop?: () => void;
  /** The newer version of the app its shell has ready. */
  updates?: AppUpdates;
  /** Who reaches Obeya from other devices; by default no one. */
  access?: Access;
  /** What goes to the devices that turned notifications on. */
  push?: Push;
  /** New commits on the upstream of the checkout Obeya runs from; none for the app or the compiled binary. */
  sources?: SourceUpdates;
  /** The plans' usage limits for the bar, fetched while the owner has it show them and a page is open. */
  usage?: UsageMeters;
  /** Where the stalls of the pages go, beside the server's own. */
  stalls?: Stalls;
  /** Claude Code, Codex and Gemini on this machine, for the Configuration's harnesses and models. */
  harnesses?: Harnesses;
  /** Which harness is at its limit: agents waiting for it look again once the owner saved a fallback. */
  limits?: HarnessLimits;
  /** Hears of every request from Obeya's own site: a scratch Obeya is in use (scratch.ts). */
  used?: () => void;
}

/** Answers what `fn` returns: as JSON, nothing as 204; a `BadRequest` or invalid JSON as 400. */
async function handle(fn: () => unknown | Promise<unknown>) {
  try {
    const out = await fn();
    if (out instanceof Response) return out;
    return out === undefined || out === null ? new Response(null, { status: 204 }) : Response.json(out);
  } catch (e) {
    if (e instanceof BadRequest) return Response.json({ code: e.code, error: e.message }, { status: 400 });
    if (e instanceof SyntaxError) return Response.json({ code: 'invalid', error: 'invalid JSON' }, { status: 400 });
    throw e;
  }
}

/** A body whose fields a route reads: anything but a JSON object is refused, as invalid JSON is. */
async function fields(req: Request): Promise<Record<string, unknown>> {
  const body: unknown = await req.json();
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequest('invalid', 'the body must be a JSON object');
  return body as Record<string, unknown>;
}

/** A body whose fields a route reads where it may send none: anything but a JSON object reads as no fields. */
async function someFields(req: Request): Promise<Record<string, unknown>> {
  const body: unknown = await req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** A route that needs what this server may run without (its configuration, voice setup, the setup assistant); a 404 without it. */
const needs =
  <T,>(x: T | undefined, fn: (x: T, req: Request) => unknown | Promise<unknown>) =>
  (req: Request): Response | Promise<Response> =>
    x ? handle(() => fn(x, req)) : notFound();

/** A click the retrospective counts (a card deleted, a command taken back, a rule proposal decided on), once it went through. */
function click<T>(c: CanvasRuntime, out: T): T {
  c.learner.noticed();
  return out;
}

/** The rest of the path after `marker`, decoded: the file a route of the workers' files serves. */
const tail = (req: Request, marker: string) => decodeURIComponent(new URL(req.url).pathname.split(marker).slice(1).join(marker));

/** A route of the workers' files: one that is not there (`null`), or a path that does not decode, is a 404. */
const files =
  <R extends Request>(fn: (req: R) => Response | null | Promise<Response | null>) =>
  async (req: R): Promise<Response> => {
    try {
      return (await fn(req)) ?? notFound();
    } catch {
      return notFound();
    }
  };

/** Routes of one area, typed as Bun types them (`req.params` from the path). */
const area = <R extends string>(routes: Bun.Serve.RoutesWithUpgrade<Socket, R>) => routes;

/** What the routes reach: what the server was given, and what it makes of it. */
interface Routing extends ServeDeps {
  updates: AppUpdates;
  access: Access;
  push: Push;
  canvases: Served;
  pages: Pages;
  /** A route on one canvas; an unknown canvas is a 404. */
  on: (fn: (c: CanvasRuntime, req: Req) => unknown | Promise<unknown>) => (req: Req) => Response | Promise<Response>;
  /** A route only for a browser on this machine. */
  here: <R extends Request>(route: (req: R, srv: Bun.Server<unknown>) => Response | Promise<Response>) => (req: R, srv: Bun.Server<unknown>) => Response | Promise<Response>;
}

/** The page and what it loads beside its bundle. */
function pageRoutes() {
  return area({
    '/': index,
    // a canvas, and a card open on it (`/c/<canvas>/card/<code>`): the page reads the address
    '/c/*': index,
    // the web app on a phone's home screen: the icons of its manifest (manifest.webmanifest, which the
    // page's bundle carries), and its service worker (sw.ts)
    '/icons/180.png': { GET: () => new Response(Bun.file(icon180), { headers: { 'cache-control': 'max-age=86400' } }) },
    '/icons/512.png': { GET: () => new Response(Bun.file(icon512), { headers: { 'cache-control': 'max-age=86400' } }) },
    '/sw.js': { GET: () => new Response(`(${worker.toString()})();\n`, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } }) },
    // pdf.js's worker, fonts and decoders, where the page draws a PDF itself (src/ui/pdf.tsx)
    '/pdfjs/*': { GET: (req) => servePdfjs(req) },
    // the voice activity detection, which the page loads once the conversation mode is turned on (src/ui/ear.ts)
    [`${VAD_BASE}*`]: { GET: (req: Request) => serveVad(req) },
    // the frame an idea's mock is written into
    '/api/mock-frame': { GET: () => serveMockFrame() },
  });
}

/** Signing in, other devices, and the pushes they get. */
function accessRoutes(x: Routing) {
  const { access, push, here } = x;
  return area({
    // a browser on this machine signing in with a link, and its page's request for the session (owner.ts)
    '/login': { GET: (req, srv) => access.loginRoute(req, srv), POST: here((req) => access.signIn(req)) },
    // such a link, for whoever holds the owner's key (the app's shell, a second start, scripts); `next`: where it leads; `once`: for one browser
    '/api/login-link': {
      POST: here(async (req) => {
        const { next, once } = await someFields(req);
        return Response.json({ url: access.owner.link(new URL(req.url).origin, typeof next === 'string' ? next : '/', once === true) });
      }),
    },
    // another device pairing: the address in the QR code (`?code=`), or the code typed into the page it got
    '/pair': { GET: (req, srv) => access.pairRoute(req, srv), POST: (req, srv) => access.pairRoute(req, srv) },
    // "Other devices": the setting, what the network allows, the devices; only on this machine
    '/api/access': {
      GET: async (req, srv) => (access.isLocal(req, srv) ? handle(async () => ({ ...(await access.view()), browser: access.browserOf(req) })) : Response.json({ local: false, tailnet: await access.tailnet() })),
      PUT: here((req) => handle(async () => ({ ...(await access.save(await req.json())), browser: access.browserOf(req) }))),
    },
    '/api/access/browsers/:id': { DELETE: here((req) => handle(() => ({ removed: access.browsers.remove(req.params.id) }))) },
    '/api/access/pair': { POST: here(() => handle(() => access.pair())) },
    '/api/access/devices/:id': { DELETE: here((req) => handle(() => ({ removed: access.remove(req.params.id) }))) },
    // the device's push subscription (`on`: Obeya has one for this device); pushes go only to paired devices
    '/api/push': {
      GET: (req) => handle(async () => {
        const device = access.deviceOf(req);
        return { key: await push.key(), on: !!device && push.subscribed(device) };
      }),
      PUT: async (req) => {
        const device = access.deviceOf(req);
        if (!device) return onlyDevices();
        return handle(async () => push.subscribe(device, await req.json()));
      },
      DELETE: (req) => {
        const device = access.deviceOf(req);
        return device ? handle(() => push.unsubscribe(device)) : onlyDevices();
      },
    },
  });
}

/** Obeya itself: the canvases and what waits on them, restarting and stopping, the app's shell and its updates, the pages' WebSockets. */
function appRoutes(x: Routing) {
  const { pages, updates, sources, restarter, stop } = x;
  const handOver = new HandOver();
  return area({
    // what waits for the owner, counted as the bar's button counts it, for the app's icon (app/src/badge.rs);
    // `seen`: the count shown there, and the answer waits until it is another (at most 50 s)
    '/api/waiting-count': {
      GET: (req) => {
        const seen = Number(new URL(req.url).searchParams.get('seen') ?? NaN);
        if (pages.waitingCount() !== seen) return Response.json({ count: pages.waitingCount() });
        return new Promise<Response>((resolve) => {
          const done = () => {
            if (pages.waitingCount() === seen && !req.signal.aborted && Date.now() < until) return;
            off();
            clearTimeout(timer);
            resolve(Response.json({ count: pages.waitingCount() }));
          };
          const until = Date.now() + WAITING_COUNT_HOLD_MS;
          const timer = setTimeout(done, WAITING_COUNT_HOLD_MS);
          const off = pages.onCount(done);
          req.signal.addEventListener('abort', done);
        });
      },
    },
    '/api/canvases': { GET: () => Response.json(pages.list()) },
    // the owner has a restart that waits for workers go ahead at once
    '/api/restart': {
      POST: () => handle(() => ({ restarting: !!restarter?.now() })),
    },
    // the app quitting, or anything that cannot send a signal (Windows has no SIGTERM): Ctrl-C over HTTP
    '/api/stop': {
      POST: () =>
        handle(() => {
          stop?.();
          return { stopping: !!stop };
        }),
    },
    // the app's shell, every few seconds while it has a newer version of the app ready
    '/api/app-update': {
      GET: () => Response.json(updates.current()),
      POST: async (req) =>
        handle(async () => {
          const body = await req.json();
          // a shell installed from a checkout has built itself anew there: in place as landed code is, so installed the same way, without asking
          if (body?.rebuilt === true) {
            restarter?.request('update');
            return { updating: !!restarter };
          }
          return updates.report(body);
        }),
    },
    // the Mac app's shell finds this Obeya running without the app that started it, so without the
    // system's permissions for it (the local network): it ends once the workers paused, and the shell
    // starts it again under itself (app/src/main.rs, `orphaned`)
    '/api/app-takeover': {
      POST: () =>
        handle(() => {
          restarter?.request('takeover');
          return { taking: !!restarter };
        }),
    },
    // a shell installed from a checkout has built itself anew while this Obeya runs on without it (started
    // from a terminal), every few seconds until it starts again: it waits while the owner dictates or
    // watches a video, as a restart does; `kept`: whether the page handed over when the shell asked
    '/api/app-rebuilt': {
      POST: (req) =>
        handle(async () => {
          const { kept } = await someFields(req);
          return { now: !restarter?.owner().length, kept: handOver.has(kept) };
        }),
    },
    // what a reload keeps, from the page before the shell started again to the page after
    '/api/app-rebuilt/handover': {
      GET: () => Response.json(handOver.take()),
      POST: (req) => handle(async () => (handOver.give(await req.json()), { ok: true })),
    },
    // the owner installs it: once the workers paused, Obeya ends for the shell to install it and start again
    '/api/app-update/install': {
      POST: () =>
        handle(() => {
          const update = updates.current();
          if (!restarter || !update || update.download) throw new BadRequest('invalid', 'no update the app can install');
          restarter.request('update');
          return { updating: true };
        }),
    },
    // new commits on the upstream of the checkout Obeya runs from
    '/api/source-update': { GET: () => Response.json(sources?.current() ?? null) },
    // the owner pulls them: a fast-forward of the checkout, after which the self-update restarts Obeya once the workers paused
    '/api/source-update/pull': { POST: needs(sources, async (s) => (await s.pull(), { source: s.current() })) },
    // the phone view's one connection: every canvas's snapshots and changes, each naming its canvas
    '/api/ws': (req, server) => pages.upgrade(req, server),
    '/api/c/:canvas/ws': (req, server) => pages.upgrade(req, server, req.params.canvas),
  });
}

/** The owner's own settings (settings.ts), read and saved in Obeya's home. */
function ownerSettingsRoutes(x: Routing) {
  const { pages, config, harnesses, usage, limits } = x;
  return area({
    // the interface language (chosen in the settings, else the system's) and the conversation language (chosen, else the interface's)
    '/api/language': {
      GET: needs(config, (c) => languageView(c.home)),
      PUT: needs(config, async (c, req) => saveLanguage(c.home, await req.json())),
    },
    // light or dark: chosen in the settings, else as the system
    '/api/theme': {
      GET: needs(config, (c) => themeView(c.home)),
      PUT: needs(config, async (c, req) => saveTheme(c.home, await req.json())),
    },
    // whether the bar shows the plan's usage limits: the meter fetches them from then on, or stops
    '/api/usage-meter': {
      GET: needs(config, (c) => switchView(c.home, 'usageMeter')),
      PUT: needs(config, async (c, req) => {
        const view = saveSwitch(c.home, 'usageMeter', await req.json());
        usage?.setOn(view.on);
        return view;
      }),
    },
    // whether the page shows what the agents cost, which Obeya counts either way: every open page follows at once
    '/api/costs': {
      GET: needs(config, (c) => switchView(c.home, 'costs')),
      PUT: needs(config, async (c, req) => {
        const view = saveSwitch(c.home, 'costs', await req.json());
        pages.everyone({ type: 'costs', shown: view.on });
        return view;
      }),
    },
    // the harness, model and effort of each group of agents, read whenever one starts; with the harnesses as far as they are known, since a menu of models waits for none
    '/api/agents': {
      GET: needs(config, async (c) => agentsView(c.home, (await harnesses?.now()) ?? [], harnesses?.preferred())),
      PUT: needs(config, async (c, req) => {
        const view = saveAgents(c.home, await req.json(), (await harnesses?.now()) ?? [], harnesses?.preferred());
        // a fallback set now takes over for the agents that wait for the limit
        limits?.changed();
        return view;
      }),
    },
    // whether agents on OpenCode may run without a sandbox on a machine that has none (`{ host, allowed }`, host null for this one), read at each start
    '/api/agents/without-sandbox': {
      PUT: needs(config, async (c, req) => {
        saveWithoutSandbox(c.home, await req.json());
        return agentsView(c.home, (await harnesses?.now()) ?? [], harnesses?.preferred());
      }),
    },
    // a harness (`{ harness }`, Claude Code where none is named) brought up to date in the background, here or on the host named (`{ host }`), at the owner's click; the view says how far it got
    '/api/agents/update': {
      POST: needs(config, async (c, req) => {
        const { harness, host } = await someFields(req);
        harnesses?.update(HARNESSES.find((h) => h === harness) ?? 'claude', typeof host === 'string' ? host : undefined);
        return agentsView(c.home, (await harnesses?.now()) ?? [], harnesses?.preferred());
      }),
    },
    // the skill for agents outside Obeya (outside-skill.ts): whether each harness here has it, and installing it at the owner's click
    '/api/outside-skill': {
      GET: needs(config, async () => outsideSkillView((await harnesses?.onMachine()) ?? [])),
    },
    '/api/outside-skill/install': {
      POST: needs(config, async () => installOutsideSkill((await harnesses?.onMachine()) ?? [])),
    },
  });
}

/** The owner's personal demo site, setting up a repository's demo site, and proposing its tags. */
function siteRoutes(x: Routing) {
  const { canvases, config } = x;
  const sites = config
    ? new SiteSetup({
        home: config.home,
        changed: () => canvases.all().forEach((c) => c.personalSiteChanged()),
        repos: () => canvases.all().flatMap((c) => c.repos.map((r) => ({ path: r.info.path, name: r.ref.name, isPublic: !!r.isPublic, ownSite: !!r.ref.share && !r.ref.shareOnPersonal, onPersonal: !!r.ref.shareOnPersonal, siteApproved: r.site?.publish === 'approved' }))),
        user: (() => {
          try {
            return userInfo().username;
          } catch {
            return '';
          }
        })(),
      })
    : undefined;
  const tagProposals = new TagProposals();
  /**
   * Proposes the tags of a repository's site: read where it runs (its first canvas), from the cards
   * of every canvas it is on, in the language of its demos (`language`: the dialog's, unsaved).
   */
  const proposeTagsFor = (home: string, input: unknown) => {
    const { path, current, language } = (input ?? {}) as { path?: unknown; current?: unknown; language?: unknown };
    if (typeof path !== 'string' || !path.trim()) throw new BadRequest('invalid', 'expected { path }');
    const sources = canvases.all().flatMap((c) => c.tagSource(expandHome(path)) ?? []);
    if (!sources.length) throw new BadRequest('invalid', 'the repository runs on no canvas');
    const vocabulary = typeof current === 'object' && current ? parseTagLines(tagLines(current as PageTags)) : undefined;
    return tagProposals.start(path, () =>
      proposeTags({
        runtime: sources[0]!.runtime,
        cwd: sources[0]!.cwd,
        language: language === 'de' || language === 'en' ? language : (sources[0]!.language ?? readDemoSettings(home).language),
        owner: ownerLanguage(home),
        ...(vocabulary ? { current: vocabulary } : {}),
        cards: sources.flatMap((s) => s.cards),
      }),
    );
  };
  return area({
    // the owner's personal demo site: set up at a host, connected with another machine's code, removed
    // from this machine; the private repositories ticked for it, and those that share there with the approval
    '/api/personal-site': {
      GET: needs(sites, (x) => x.view()),
      DELETE: needs(sites, (x) => x.remove()),
    },
    '/api/personal-site/setup': { POST: needs(sites, async (x, req) => x.setupPersonal(await req.json())) },
    '/api/personal-site/connect': { POST: needs(sites, async (x, req) => x.connect(await req.json())) },
    '/api/personal-site/code': { GET: needs(sites, (x) => x.code()) },
    '/api/personal-site/private': { POST: needs(sites, async (x, req) => x.allow(await req.json())) },
    '/api/personal-site/approved': { POST: needs(sites, async (x, req) => x.approved(await req.json())) },
    // "Set up a demo site" for a repository: started, followed, and taken into its settings
    '/api/site-setup': {
      GET: needs(sites, (x, req) => ({ job: x.repoJob(new URL(req.url).searchParams.get('path') ?? '') })),
      POST: needs(sites, async (x, req) => ({ job: x.setupRepo(await req.json()) })),
      DELETE: needs(sites, (x, req) => (x.doneWith(new URL(req.url).searchParams.get('path') ?? ''), {})),
    },
    // "Have an agent propose the tags" at a demo site's tags: started, followed, and taken into the field
    '/api/tag-proposal': {
      GET: needs(config, (_, req) => {
        const path = new URL(req.url).searchParams.get('path') ?? '';
        return { job: tagProposals.job(path), available: !!path && canvases.all().some((c) => c.repos.some((r) => resolve(r.info.path) === resolve(expandHome(path)))) };
      }),
      POST: needs(config, async (c, req) => ({ job: proposeTagsFor(c.home, await req.json()) })),
      DELETE: needs(config, (_, req) => (tagProposals.doneWith(new URL(req.url).searchParams.get('path') ?? ''), {})),
    },
  });
}

/** What this machine needs: voice in, and the setup assistant. */
function setupRoutes(x: Routing) {
  const { access, voiceSetup: setup, machine, here } = x;
  /** The system's folder dialog, for a browser on this machine that has one. */
  const picker = (req: Request, srv: Bun.Server<unknown>) => !!machine?.picker && access.isLocal(req, srv);
  return area({
    // what Obeya's own voice in needs here, and installing it
    '/api/voice-setup': { GET: needs(setup, (s) => s.view()) },
    '/api/voice-setup/install': { POST: needs(setup, (s) => s.install()) },
    '/api/voice-setup/measure': { POST: needs(setup, (s) => s.measure()) },
    // a cloud service for voice in: tested and used (PUT), or back to this machine (DELETE)
    '/api/voice-setup/cloud': {
      PUT: needs(setup, async (s, req) => s.useCloud(await req.json())),
      DELETE: needs(setup, (s) => s.useLocal()),
    },
    // a fast cloud model for the conversation mode: tested and used (PUT), or back to Claude Haiku (DELETE)
    '/api/voice-setup/converse': {
      PUT: needs(setup, async (s, req) => s.useConverseCloud(await req.json())),
      DELETE: needs(setup, (s) => s.useConverseClaude()),
    },
    // the setup assistant: what Obeya needs on this machine, installed, logged in; then the first canvas
    '/api/setup': { GET: needs(machine, (m) => m.view()) },
    '/api/setup/install': { POST: needs(machine, async (m, req) => m.install(await req.json())) },
    '/api/setup/login': { POST: needs(machine, async (m, req) => m.login(await req.json())) },
    '/api/setup/token': { POST: needs(machine, async (m, req) => m.saveToken(await req.json())) },
    // a login to Codex for a card whose session lost it, here or on a host: started, then followed
    '/api/setup/codex-login': {
      POST: needs(machine, async (m, req) => m.codexLogin(await req.json())),
      GET: needs(machine, (m, req) => m.codexLoginState(new URL(req.url).searchParams.get('id') ?? '')),
    },
    '/api/setup/identity': { POST: needs(machine, async (m, req) => m.identity(await req.json())) },
    '/api/setup/folder': { POST: needs(machine, async (m, req) => m.folder(await req.json())) },
    // setting up git in a folder that has none: what the first commit holds, then the commit
    '/api/setup/git-preview': { POST: needs(machine, async (m, req) => m.gitPreview(await req.json())) },
    '/api/setup/git': { POST: needs(machine, async (m, req) => m.gitSetup(await req.json())) },
    '/api/setup/canvas': { POST: needs(machine, async (m, req) => m.canvas(await req.json())) },
    // the system's folder dialog, open as long as the owner takes; whether it is offered here (GET);
    // only on this machine, as it opens on this machine's screen
    '/api/setup/pick': {
      GET: (req, srv) => Response.json({ picker: picker(req, srv) }),
      POST: machine
        ? here(async (req, srv) => {
            srv.timeout(req, 0);
            const { prompt } = await someFields(req);
            return handle(() => machine.pick(typeof prompt === 'string' ? prompt : ''));
          })
        : notFound,
    },
  });
}

/** The demo settings' dialog, and a render's narration clips. */
function demoSettingsRoutes(x: Routing) {
  const { demoSettings, narration } = x;
  return area({
    // the demo settings: narration language and voice, read by every render
    '/api/demo-settings': {
      GET: needs(demoSettings, (d) => d.demo()),
      PUT: needs(demoSettings, async (d, req) => d.saveDemo(await req.json())),
    },
    // a voice as the owner chooses it: checked, installed (in the background), heard in a sample;
    // and what else a render needs on this machine
    '/api/demo-settings/check': { POST: needs(demoSettings, async (d, req) => d.checkDemo(await req.json())) },
    '/api/demo-settings/setup': { POST: needs(demoSettings, async (d, req) => d.demoSetup(await req.json())) },
    '/api/demo-settings/install': { POST: needs(demoSettings, async (d, req) => d.installDemoVoice(await req.json())) },
    '/api/demo-settings/sample': {
      POST: async (req) => {
        if (!demoSettings) return notFound();
        const input = await req.json().catch(() => null);
        return demoSettings.sampleDemoVoice(input).then(
          (wav) => new Response(wav, { headers: { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store' } }),
          (e) => handle(() => Promise.reject(e)),
        );
      },
    },
    // a demo's narration clip, in the voice Obeya holds loaded across renders (narration.ts)
    '/api/narration/clip': { POST: narration ? clipRoute(narration) : notFound },
    // and heard back for the times of its words
    '/api/narration/hear': { POST: narration ? hearRoute(narration) : notFound },
  });
}

/** Obeya's configuration, and its repositories' settings for everyone. */
function configRoutes(x: Routing) {
  const { config } = x;
  return area({
    // Obeya's configuration: read, checked while the owner edits it, and saved (Obeya then starts again)
    '/api/config': {
      GET: needs(config, (c) => c.view()),
      PUT: needs(config, async (c, req) => c.save(await req.json())),
    },
    // "Take over into the repository for everyone": a repository's settings for this machine into its .obeya/settings.json
    '/api/config/share-settings': { POST: needs(config, async (c, req) => c.shareSettings(await req.json())) },
    // a repository's commands, new or changed on its default branch, confirmed by the owner: they count from now on
    '/api/config/trust': { POST: needs(config, async (c, req) => (await c.trust(await req.json()), {})) },
    // the panel under a canvas's title: what deleting it takes with it, counted now; and deleting it, apart from any draft
    '/api/config/canvases/:id/deletion': { GET: needs(config, (c, req) => c.deletion((req as Req).params.id!)) },
    '/api/config/canvases/:id': { DELETE: needs(config, (c, req) => c.deleteCanvas((req as Req).params.id!)) },
    // "Try again": what did not start as the configuration has it tries again
    '/api/config/retry': { POST: needs(config, (c) => c.retry()) },
    // what the configuration amounts to and what is wrong with it: as saved, or a draft as the owner edits it
    '/api/config/check': {
      GET: needs(config, (c) => c.checkSaved()),
      POST: needs(config, async (c, req) => c.check(await req.json())),
    },
  });
}

const entryKind = (kind: string | undefined): EntryKind => {
  const k = ENTRY_KINDS.find((x) => x === kind);
  if (!k) throw new BadRequest('invalid', 'the kind is issue or pr');
  return k;
};

/** A canvas, its cards and groups, and what a card's work did. */
function canvasRoutes(x: Routing) {
  const { pages, on } = x;
  return area({
    // the owner has the restart of a repository's agents that waits for them go ahead at once
    '/api/c/:canvas/restart': { POST: on((c) => ({ restarting: c.restartNow() })) },
    // the owner pauses the canvas's agents at work (and holds its queue), or resumes its paused ones
    '/api/c/:canvas/pause': { POST: on((c) => c.pauseAgents()) },
    '/api/c/:canvas/resume': { POST: on((c) => c.resumeAgents()) },
    '/api/c/:canvas/canvas': { GET: on((c) => c.board.snapshot()) },
    '/api/c/:canvas/cards': { POST: on(async (c, req) => c.board.create((await fields(req)) as unknown as NewCard)) },
    // from "Configuration", for a repository without settings of its own: the card that writes them
    '/api/c/:canvas/adapter-setup': { POST: on(async (c, req) => c.adapterSetupCard(String((await fields(req)).repo))) },
    // from the note on a plan directory: the card that prepares one of its docs as a project, started
    '/api/c/:canvas/prepare-plan-doc': {
      POST: on(async (c, req) => {
        const { repo, file } = await fields(req);
        return c.preparePlanDoc(String(repo), String(file));
      }),
    },
    // "Commit to a new branch and free the clone" on a clone that uncommitted changes block, in the Workspaces list
    '/api/c/:canvas/workspaces/leftovers': {
      POST: on(async (c, req) => {
        const { repo, host, path } = await fields(req);
        return c.keepLeftovers(String(repo), String(host), String(path));
      }),
    },
    // the owner moved the note on a repository's plan directory
    '/api/c/:canvas/plan-dirs/:repo': {
      PATCH: on(async (c, req) => c.board.movePlanDirNote(req.params.repo!, await req.json())),
    },
    // the note of the issues or pull requests Obeya proposes by itself: moved by the owner, and its list
    '/api/c/:canvas/entries/:kind': {
      GET: on((c, req) => c.entries.list(entryKind(req.params.kind))),
      PATCH: on(async (c, req) => c.entries.move(entryKind(req.params.kind), await req.json())),
    },
    // the owner has the note or its new entries (`urls`: those listed) in view: none of them is new any more
    '/api/c/:canvas/entries/:kind/seen': {
      POST: on(async (c, req) => {
        const { urls } = await fields(req);
        return c.entries.seen(entryKind(req.params.kind), Array.isArray(urls) ? urls.map(String) : undefined);
      }),
    },
    // the owner picks one from the note's list: it comes onto the canvas as a proposal
    '/api/c/:canvas/entries/:kind/bring': { POST: on(async (c, req) => ({ card: await c.entries.bring(entryKind(req.params.kind), String((await fields(req)).url)) })) },
    // the owner opened one of its proposals
    '/api/c/:canvas/entries/:kind/open': { POST: on(async (c, req) => c.entries.open(String((await fields(req)).card))) },
    // "Turn on" where a card offers it, for that card's repository; and "No thanks"
    '/api/c/:canvas/entries/:kind/on': { POST: on(async (c, req) => c.proposeEntries(entryKind(req.params.kind), String((await fields(req)).repo))) },
    '/api/c/:canvas/entry-hint': { DELETE: on((c) => c.entries.endHint()) },
    '/api/c/:canvas/cards/:id': {
      PATCH: on(async (c, req) => c.patch(req.params.id!, (await fields(req)) as CardPatch)),
      DELETE: on((c, req) => click(c, c.remove(req.params.id!))),
    },
    // groups: a new one with its first cards (and a colour, when one comes back), a new name, the
    // end of one, and cards put into one (`group: null`: none)
    '/api/c/:canvas/groups': {
      POST: on(async (c, req) => {
        const { name, cards, hue } = (await fields(req)) as { name?: string; cards?: string[]; hue?: number };
        return c.board.createGroup(name, cards, hue);
      }),
    },
    '/api/c/:canvas/groups/:id': {
      PATCH: on(async (c, req) => c.board.renameGroup(req.params.id!, (await fields(req)).name as string | undefined)),
      DELETE: on((c, req) => c.board.deleteGroup(req.params.id!)),
    },
    '/api/c/:canvas/assign': {
      POST: on(async (c, req) => {
        const { cards, group } = (await fields(req)) as { cards?: string[]; group?: string | null };
        return c.board.group(cards, group ?? null);
      }),
    },
    '/api/c/:canvas/dependencies': {
      POST: on(async (c, req) => { const { from, to } = (await fields(req)) as { from: string; to: string }; c.board.connect(from, to); }),
      DELETE: on(async (c, req) => { const { from, to } = (await fields(req)) as { from: string; to: string }; c.board.connect(from, to, true); }),
    },
    '/api/c/:canvas/cards/:id/restore': { POST: on((c, req) => c.restore(req.params.id!)) },
    '/api/c/:canvas/cards/:id/archive': { POST: on((c, req) => c.board.archive([req.params.id!])) },
    '/api/c/:canvas/cards/:id/unarchive': { POST: on((c, req) => c.board.unarchive(req.params.id!)) },
    // the archive, newest first, a page at a time (`count`, `after`: the page before's `next`), each project
    // with its workstreams; `q`: those holding its words (`from`: the page before's `next`; `labels`:
    // the archive's labels in the owner's words; `everywhere`: for the search across canvas and archive);
    // `ids` or `code`: the entries of these cards, or the one holding the card an address names.
    // Posting archives every finished card of the owner's.
    '/api/c/:canvas/archive': {
      GET: on((c, req) => {
        const p = new URL(req.url).searchParams;
        const count = Math.min(ARCHIVE_PAGE_MAX, Math.max(1, Number(p.get('count')) || ARCHIVE_PAGE_MAX));
        const ids = p.get('ids');
        if (ids !== null) return { items: c.board.archived.entries(ids.split(',').filter(Boolean).slice(0, ARCHIVE_PAGE_MAX)) };
        const code = p.get('code');
        if (code) return { items: c.board.archived.entry(code) };
        const q = p.get('q')?.trim();
        if (!q) return c.board.archived.page(count, p.get('after') ?? undefined);
        let labels: Record<string, string> = {};
        try {
          labels = JSON.parse(p.get('labels') ?? '{}') as Record<string, string>;
        } catch {}
        return c.board.archived.search(q, { count, from: Number(p.get('from')) || 0, labels, everywhere: p.has('everywhere') });
      }),
      POST: on((c) => ({ ids: c.board.archiveDone() })),
    },
    '/api/c/:canvas/cards/:id/act': { POST: on(async (c, req) => c.press(req.params.id!, (await fields(req)) as unknown as CardAction)) },
    // a script acting as the card's agent, in a scratch Obeya whose workers are idle (scripts/scratch-obeya.ts --say)
    '/api/c/:canvas/cards/:id/stand-in': { POST: on(async (c, req) => ({ result: await c.standIn(req.params.id!, (await fields(req)) as Parameters<typeof c.standIn>[1]) })) },
    // a card's log, its latest page; `?before=<id>` the page before that line
    '/api/c/:canvas/cards/:id/events': {
      GET: on((c, req) => {
        const before = Number(new URL(req.url).searchParams.get('before'));
        return c.board.events(req.params.id!, Number.isInteger(before) && before > 0 ? before : undefined);
      }),
    },
    // the skills the owner can ask the card's agent for by `/name`, for the field's menu
    '/api/c/:canvas/cards/:id/skills': { GET: on((c, req) => c.skillsOf(req.params.id!)) },
    // what the card's work changes: its files with lines added and removed, with `?full` the diff too
    '/api/c/:canvas/cards/:id/diff': { GET: on((c, req) => c.diff(req.params.id!, new URL(req.url).searchParams.has('full'))) },
    // the app running in the card's workspace: whether it answers, and the owner opening it to try it by hand
    '/api/c/:canvas/cards/:id/app': { GET: on((c, req) => c.appUp(req.params.id!)) },
    '/api/c/:canvas/cards/:id/app/open': {
      GET: async (req, srv) => {
        const c = pages.canvas(req.params.canvas);
        if (!c) return notFound();
        const text = (body: string, status: number) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        let url: string | null = null;
        try {
          url = await c.openApp(req.params.id);
        } catch (e) {
          if (!(e instanceof BadRequest)) throw e;
        }
        const card = c.board.item(req.params.id);
        if (!url || !card) return text(c.board.t.worker.appGone, 404);
        // never the app's own address, where it would share the browser's cookies with Obeya and other apps, and which another device does not reach
        try {
          url = await x.access.openApp(req, srv, { id: card.id, code: card.short ?? card.id }, appOf(() => c, card.id));
        } catch (e) {
          return text(c.board.t.worker.appUnreachable((e as Error).message), 502);
        }
        return new Response(null, { status: 302, headers: { location: url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
      },
    },
    '/api/c/:canvas/cards/:id/plan': { GET: on((c, req) => c.board.planDoc(req.params.id!)) },
    // a project's decisions and the idea it came from
    '/api/c/:canvas/cards/:id/history': { GET: on((c, req) => c.board.projectHistory(req.params.id!)) },
    // a demo as a file to pass on, where the repository has no share target (`?as=zip|html`)
    '/api/c/:canvas/cards/:id/export': {
      GET: on(async (c, req) => {
        const as = new URL(req.url).searchParams.get('as');
        if (as !== 'zip' && as !== 'html') throw new BadRequest('invalid', 'as must be zip or html');
        // which of the card's demos, by its handover (`?demo=`); the latest without
        const demo = Number(new URL(req.url).searchParams.get('demo') ?? NaN);
        const f = await c.sharing.export(req.params.id!, as, Number.isInteger(demo) ? demo : undefined);
        return new Response(f.data, { headers: { 'content-type': f.type, 'content-disposition': `attachment; filename="${f.name}"`, 'cache-control': 'no-store' } });
      }),
    },
  });
}

/** Screenshots and files for a message, and the files of the workers' work. */
function fileRoutes(x: Routing) {
  const { pages, on, here } = x;
  return area({
    // a screenshot for a message: uploaded first, the message then names it by id
    '/api/c/:canvas/images': {
      POST: on(async (c, req) => ({ id: c.images.save(new Uint8Array(await req.arrayBuffer()), req.headers.get('content-type') ?? '') })),
    },
    // a file of another kind for a message: Obeya keeps it, and the field gets its path (`?name`: what it was called)
    '/api/c/:canvas/files': {
      POST: on(async (c, req) => {
        if (Number(req.headers.get('content-length')) > MAX_FILE_BYTES) throw new BadRequest('fileTooLarge', `a file may have at most ${MAX_FILE_BYTES} bytes`);
        return { path: c.files.save(new Uint8Array(await req.arrayBuffer()), new URL(req.url).searchParams.get('name') ?? '') };
      }),
    },
    // a file of another kind dropped in a browser: where it lies on this machine, if Obeya finds exactly one that fits
    '/api/c/:canvas/files/find': {
      POST: on(async (_c, req) => ({ path: await findDropped((await fields(req)) as unknown as Dropped) })),
    },
    // an image dropped in the app, which names it by its path: its bytes, for the page to attach it as a screenshot
    '/api/c/:canvas/files/local': {
      GET: on((_c, req) => {
        const image = localImage(new URL(req.url).searchParams.get('path') ?? '');
        if (!image) throw new BadRequest('imageType', 'no image on this machine');
        return new Response(Bun.file(image.file), { headers: { 'content-type': image.type, 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' } });
      }),
    },
    // a file Obeya keeps for a message (`/files`), opened from the conversation: shown, never run; a PDF in the browser's viewer
    '/api/c/:canvas/files/stored/:id/:name': {
      GET: on(async (c, req) => {
        const file = await c.files.stored(req.params.id!, req.params.name!);
        if (!file) return notFound();
        if (/\.pdf$/i.test(file)) return servePdf(Bun.file(file), req.params.name!);
        return new Response(Bun.file(file), { headers: { 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' } });
      }),
    },
    '/api/c/:canvas/images/:file': {
      GET: (req) => {
        const file = pages.canvas(req.params.canvas)?.images.path(req.params.file);
        return file ? new Response(Bun.file(file), { headers: { 'cache-control': 'private, max-age=31536000, immutable' } }) : notFound();
      },
    },
    // an HTML artifact's page may load files from folders beside it
    '/api/c/:canvas/cards/:id/demo/*': {
      GET: files((req) => {
        const demo = pages.canvas(req.params.canvas)?.board.demoFiles(req.params.id);
        return demo ? serveDemoFile(demo, tail(req, '/demo/'), req) : null;
      }),
    },
    // a demo a later handover replaced, which the owner went back to
    '/api/c/:canvas/cards/:id/demos/:n/*': {
      GET: files((req) => {
        const n = Number(req.params.n);
        const demo = Number.isInteger(n) && n >= 0 ? pages.canvas(req.params.canvas)?.board.demoFiles(req.params.id, n) : null;
        const route = `/demos/${n}/`;
        return demo ? serveDemoFile(demo, tail(req, route), req, route) : null;
      }),
    },
    // a file the card's work made or changed, for its left column; `?download` to save it
    '/api/c/:canvas/cards/:id/files/*': {
      GET: files((req) => {
        const c = pages.canvas(req.params.canvas);
        return c ? serveCardFile(tail(req, '/files/'), new URL(req.url).searchParams.has('download'), req, (path) => c.cardFile(req.params.id, path)) : null;
      }),
    },
    // opens a file of the card's work with the system's app (`show`: in its folder), or without `file` its workspace, on this machine only: from another device the browser downloads it
    '/api/c/:canvas/cards/:id/open': {
      POST: here(
        on(async (c, req) => {
          const { file, show } = await someFields(req);
          if (file === undefined) return void (await c.openWorkspace(req.params.id!));
          if (typeof file !== 'string') throw new BadRequest('invalid', 'file must be a path');
          await c.openCardFile(req.params.id!, file, show === true);
        }),
      ),
    },
    // a file a looked-up answer comes with; `?download` to save it
    '/api/c/:canvas/threads/:thread/files/*': {
      GET: files((req) => {
        const c = pages.canvas(req.params.canvas);
        return c ? serveAnswerFile(c.answerDir(Number(req.params.thread)), tail(req, '/files/'), new URL(req.url).searchParams.has('download'), req) : null;
      }),
    },
    // opens an answer's file (`file`), or its thread's directory, with the system's app
    '/api/c/:canvas/threads/:thread/open': {
      POST: here(
        on(async (c, req) => {
          const { file } = await someFields(req);
          await c.openAnswerFile(Number(req.params.thread), file as string | undefined);
        }),
      ),
    },
  });
}

/** The Coordinator's sheet, looked-up answers, and what the retrospective and sharing ask of the owner. */
function talkRoutes(x: Routing) {
  const { pages, config, on } = x;
  return area({
    // "Make it a card": a looked-up thread moves onto a Question card
    '/api/c/:canvas/threads/:thread/card': { POST: on((c, req) => c.answers.toCard(Number(req.params.thread))) },
    // "Start as a task" at an errand's answer: the thread becomes a task with its conversation, and starts
    '/api/c/:canvas/threads/:thread/task': { POST: on((c, req) => click(c, c.threadAsTask(Number(req.params.thread)))) },
    // "Show as walkthrough": the answer told again, as the next answer, in the sheet or in a card's conversation
    '/api/c/:canvas/talk/:talk/walkthrough': { POST: on((c, req) => c.answers.showAsWalkthrough(Number(req.params.talk))) },
    '/api/c/:canvas/cards/:id/events/:ev/walkthrough': { POST: on((c, req) => c.answers.showEventAsWalkthrough(req.params.id!, Number(req.params.ev))) },
    // a walkthrough as its player reads it while it grows; `?playing=<slide>` while it plays, so the voice speaks that first
    '/api/c/:canvas/threads/:thread/walkthroughs/:name': {
      GET: (req) => {
        const c = pages.canvas(req.params.canvas);
        const playing = new URL(req.url).searchParams.get('playing');
        const w = c?.answers.walkthrough(Number(req.params.thread), req.params.name, playing === null ? undefined : Number(playing));
        return w ? Response.json(w, { headers: { 'cache-control': 'no-store' } }) : notFound();
      },
    },
    // a wish or a bug for Obeya's makers: the issue's text as a small job writes it, for the owner to check and open on GitHub
    '/api/c/:canvas/wish': {
      POST: on(async (c, req) => {
        const { said, answer, title, body, images, app } = await fields(req);
        if (typeof said !== 'string' || !said.trim()) throw new BadRequest('emptyText', 'said must be a non-empty string');
        const ids = Array.isArray(images) ? images.filter((i): i is string => typeof i === 'string') : [];
        const server = config?.view().server;
        return c.writeWish(
          { said, ...(typeof answer === 'string' ? { answer } : {}), ...(typeof title === 'string' ? { title } : {}), ...(typeof body === 'string' ? { body } : {}) },
          footerOf(server?.version ?? VERSION, server?.commit ?? null, app === true),
          ids,
        );
      }),
    },
    '/api/c/:canvas/preferences': {
      POST: on(async (c, req) => {
        const { text, target } = (await fields(req)) as { text: string; target?: string };
        c.remember(text, target ? { repos: [target] } : {});
      }),
    },
    '/api/c/:canvas/preferences/:id': {
      PATCH: on(async (c, req) => c.board.setPreference(Number(req.params.id), (await fields(req)).text as string)),
      DELETE: on((c, req) => c.board.setPreference(Number(req.params.id), null)),
    },
    '/api/c/:canvas/preferences/:id/accept': {
      POST: on(async (c, req) => {
        const { text, target } = (await someFields(req)) as { text?: string; target?: string | null };
        return click(c, c.acceptRule(Number(req.params.id), text, target));
      }),
    },
    '/api/c/:canvas/preferences/:id/reject': { POST: on((c, req) => click(c, c.rejectRule(Number(req.params.id)))) },
    // a value for a repository's setting the work retrospective proposed: taken on this machine or for everyone (`where`), or rejected
    '/api/c/:canvas/setting-proposals/:id/take': {
      POST: on(async (c, req) => {
        const { where, value } = await someFields(req);
        return click(c, (await c.takeSetting(Number(req.params.id), where, value)) ?? {});
      }),
    },
    '/api/c/:canvas/setting-proposals/:id/reject': { POST: on((c, req) => click(c, c.rejectSetting(Number(req.params.id)))) },
    // the owner's edit of its value so far, as the field shows it (null: as proposed), which a retrospective replacing it builds on
    '/api/c/:canvas/setting-proposals/:id/draft': {
      PUT: on(async (c, req) => {
        const { draft } = await someFields(req);
        if (draft !== null && typeof draft !== 'string') throw new BadRequest('invalid', 'draft is a string or null');
        c.board.draftSetting(Number(req.params.id), draft);
      }),
    },
    // "Share again" for many outdated pages at once (or, with `tags`, the pages without tags): `count` of them, the newest demos first, or all (null)
    '/api/c/:canvas/reshare': {
      POST: on(async (c, req) => {
        const { count, tags } = (await someFields(req)) as { count?: number | null; tags?: unknown };
        if (count != null && !(Number.isInteger(count) && count > 0)) throw new BadRequest('invalid', 'count must be a positive integer or null');
        // `tags`: the pages without tags, tagged and shared again ("N pages without tags")
        c.sharing.reshareMany(count ?? null, tags === true);
      }),
      // "Hide": puts away what the finished run says, and the notice of outdated pages until a newer change
      DELETE: on((c) => c.sharing.dismissResharing()),
    },
    '/api/c/:canvas/reshare/stop': { POST: on((c) => c.sharing.stopResharing()) },
    // the card's latest demo was narrated anew in its directory (the demo skill's `--revoice`)
    '/api/c/:canvas/cards/:id/demo-rebuilt': { POST: on((c, req) => c.sharing.rebuilt(req.params.id!)) },
    // the owner has the Coordinator's sheet in view: the answers waiting there are read; with `ids`, those a project's sheet shows
    '/api/c/:canvas/talk/read': {
      POST: on(async (c, req) => {
        const { ids } = await someFields(req);
        if (ids !== undefined && !(Array.isArray(ids) && ids.every((i) => Number.isInteger(i)))) throw new BadRequest('invalid', 'ids must be a list of exchange ids');
        c.board.sheet.read(ids as number[] | undefined);
      }),
    },
    // the owner stops a look-up before its answer came, and lets it go on ("Resume")
    '/api/c/:canvas/talk/:id/stop': { POST: on((c, req) => c.answers.stop(Number(req.params.id))) },
    '/api/c/:canvas/talk/:id/resume': { POST: on((c, req) => c.answers.goOnWith(Number(req.params.id))) },
    // the owner no longer wants the step the Coordinator waits on a card for ("Stop waiting")
    '/api/c/:canvas/talk/:id/unwait': {
      POST: on(async (c, req) => ({ stopped: c.commander.unwait(Number(req.params.id), String((await someFields(req)).card ?? '')) })),
    },
  });
}

/** The app of the card `id`, for the proxy in front of it, on the canvas `on` finds. */
const appOf = (on: () => CanvasRuntime | undefined, id: string): App => ({
  at: async () => (await on()?.appTarget(id)) ?? null,
  offered: () => !!on()?.board.item(id)?.app,
});

/** What the owner says or types, for the open card's agent or the Coordinator. */
function voiceRoutes(x: Routing) {
  const { transcriber, restarter, on } = x;
  const { usage } = x;
  const conversations =
    x.converse &&
    new Conversations({
      ...x.converse,
      hold: (what, busy) => restarter?.hold(what, busy ? ['voice'] : []),
      ...(usage ? { usage: () => usage.now() } : {}),
    });
  /** The one a page speaks in; gone, the page begins a new one. */
  const conversation = (id: string) => {
    const running = conversations?.of(id);
    if (!running) throw new BadRequest('invalid', 'this conversation is over');
    return running;
  };
  /** The recordings that arrived whole, for a page that lost the answer. */
  const arrived = new Arrived();
  /**
   * A restart waits for what the owner said on the server's own count too, until its answer is
   * written, whether or not the page that sent it still holds it off: one that came while Whisper
   * wrote lost the words (until 2026-10-14).
   */
  let answering = 0;
  const holdingRestart =
    <T,>(fn: (c: CanvasRuntime, req: Req) => Promise<T>) =>
    async (c: CanvasRuntime, req: Req): Promise<T> => {
      const holder = `request ${++answering}`;
      restarter?.hold(holder, ['voice']);
      try {
        return await fn(c, req);
      } finally {
        restarter?.hold(holder);
      }
    };
  return area({
    // what the owner said (audio), for the open card's agent or the Coordinator; the body is the
    // recording, or a form with it (`audio`) and the words typed in the field before it (`text`)
    '/api/c/:canvas/voice': {
      POST: on(holdingRestart(async (c, req) => {
        // screenshots shown with the recording (`?image=<id>`, repeated), checked before transcribing
        const params = new URL(req.url).searchParams;
        const images = params.getAll('image');
        c.images.resolve(images);
        // `?replyTo=<event>`: said in reply to that message of the open card's conversation; with
        // no card open, `?replyTo=<exchange>.<part>` to that message of the sheet (`TalkRef`)
        const replyTo = replyParam(params.get('replyTo'));
        const form = req.headers.get('content-type')?.startsWith('multipart/form-data') ? await req.formData() : null;
        const audio = form ? form.get('audio') : await req.blob();
        if (!(audio instanceof Blob)) throw new BadRequest('invalid', 'audio expected');
        arrived.add(params.get('sent'));
        // a browser sends a form's line breaks as CRLF: they go on as typed
        const field = form?.get('text');
        const typed = typeof field === 'string' ? field.replace(/\r\n/g, '\n') : undefined;
        let text: string | null;
        try {
          text = await transcribe(transcriber, c, audio);
        } catch (e) {
          // the cloud service failed or refused: the owner reads why under the mic, and the words stay in the field
          if (!(e instanceof CloudError)) throw e;
          console.error(`voice on ${c.id}: ${e.service} failed: ${e.message}`);
          return { confirm: c.board.t.voice.cloudFailed(e.service, e.message), unheard: true };
        }
        // `?listen`: dictated into a field, the words go back to it and nowhere else
        if (params.has('listen')) {
          console.log(`dictated on ${c.id}: ${text === null ? '(not understood)' : text || '(nothing)'}`);
          return text ? { confirm: '', quiet: true, text } : unheard(c, text);
        }
        // what stood in the field goes first; nothing heard sends nothing, the field keeps it
        const words = text && typed?.trim() ? `${typed.trim()}${/\n/.test(typed.trim()) ? '\n\n' : ' '}${text}` : text;
        // `?at=<seconds>&still=<image>&demo=<handover>`: said about that place in the open card's demo video (`demo`: an earlier one)
        const at = params.get('at');
        const demo = Number(params.get('demo') || NaN);
        const spot = at !== null && at !== '' ? { at: Number(at), ...(params.get('still') ? { still: params.get('still')! } : {}), ...(Number.isInteger(demo) ? { demo } : {}) } : undefined;
        return heard(c, words, focusOf(req, c), images, { ...(replyTo ? { replyTo } : {}), ...(spot ? { spot } : {}) });
      })),
    },
    // whether the recording the page named `?sent=<id>` arrived, for a page that lost the answer
    '/api/c/:canvas/voice/arrived/:id': { GET: on((_c, req) => ({ arrived: arrived.has(req.params.id!) })) },
    // the owner started speaking: transcription and the Coordinator get ready meanwhile; `?ahead=1`:
    // the owner may speak soon (the cursor went into Obeya's field), rather than speaking now
    '/api/c/:canvas/voice/warm': {
      POST: on((c, req) => {
        transcriber.warm?.(new URL(req.url).searchParams.get('ahead') === '1');
        c.commander.warm();
      }),
    },
    // the conversation mode (converse.ts): what Obeya says and does, as long as the page holds it open
    // under an id of its own, by which its words come back
    '/api/c/:canvas/converse/:id': {
      GET: on((c, req) => {
        if (!conversations) throw new BadRequest('invalid', 'this Obeya has no conversation mode');
        return conversations.open(c, req.params.id!, req.signal);
      }),
    },
    // an utterance (audio), with the card or project in view; `over`: what Obeya was saying when they spoke into it
    '/api/c/:canvas/converse/:id/say': {
      POST: on(async (c, req) => {
        const q = new URL(req.url).searchParams;
        const audio = await req.blob();
        const over = q.get('over');
        conversation(req.params.id!).hear(Number(q.get('draft')), audio, focusOf(req, c), {
          ended: Number(q.get('ended')) || 0,
          length: Number(q.get('length')) || 0,
          heard: Number(q.get('heard')) || 0,
          ...(over ? { over } : {}),
        });
      }),
    },
    // the owner went to this canvas: whether the conversation goes on here (else the page begins one here)
    '/api/c/:canvas/converse/:id/move': { POST: on((c, req) => ({ moved: conversation(req.params.id!).moveTo(c) })) },
    '/api/c/:canvas/converse/:id/signal': { POST: on(async (_c, req) => void conversation(req.params.id!).signal((await fields(req)) as unknown as ConverseSignal)) },
    '/api/c/:canvas/command': {
      POST: on(async (c, req) => {
        // `field`: typed into that field of the open card rather than into the Coordinator's sheet
        // `replyTo`: typed in reply to that message of the open card's conversation, or with no card open of the sheet (`TalkRef`)
        // `spot`: typed about that place in the open card's demo video
        // `spoken`: dictated into that field, maybe edited by hand since: spoken words, not typed ones
        const { text, images, field, replyTo, spot, spoken } = (await fields(req)) as { text: string; images?: string[]; field?: unknown; replyTo?: unknown; spot?: SpotInput; spoken?: unknown };
        // a screenshot alone may speak for itself to the open card's agent
        const card = focusOf(req).card;
        const open = card ? c.board.item(card) : undefined;
        const toAgent = !!open && listens(open, isField(field) ? { field } : {});
        if (typeof text !== 'string' || (!text.trim() && !(toAgent && images?.length))) throw new BadRequest('emptyText', 'text must be a non-empty string');
        // screenshots pasted into the typed command go to the cards it creates or concerns
        c.images.resolve(images);
        return heard(c, text.trim(), focusOf(req, c), images ?? [], { ...(spoken === true ? { dictated: true } : { typed: true }), ...(isField(field) ? { field } : {}), ...(typeof replyTo === 'number' || isTalkRef(replyTo) ? { replyTo } : {}), ...(spot ? { spot } : {}) });
      }),
    },
    '/api/c/:canvas/command/undo': {
      POST: on(async (c, req) => click(c, { undone: c.commander.undo((await fields(req)).token as string) })),
    },
  });
}
export function serve(served: Served | CanvasRuntime[], port: number, deps: ServeDeps) {
  const { development = false, used, config, restarter, sources, usage, stalls } = deps;
  const updates = deps.updates ?? new AppUpdates();
  const access = deps.access ?? new Access({ store: new Store(':memory:'), tailscale: new Tailscale(null) });
  const push = deps.push ?? new Push({ store: access.store });
  const gate: Gate = used
    ? {
        hosts: () => access.hosts(),
        admit: (req, srv, route) => {
          used();
          return access.admit(req, srv, route);
        },
      }
    : access;
  const canvases = Array.isArray(served) ? { all: () => served } : served;
  const pages = new Pages({ canvases, access, push, updates, restarter, sources, usage, stalls, costs: () => !!config && switchView(config.home, 'costs').on });
  const x: Routing = {
    ...deps,
    updates,
    access,
    push,
    canvases,
    pages,
    on: (fn) => (req) => {
      const c = pages.canvas(req.params.canvas!);
      return c ? handle(() => fn(c, req)) : Response.json({ code: 'invalid', error: 'unknown canvas' }, { status: 404 });
    },
    here: (route) => (req, srv) => (access.isLocal(req, srv) ? route(req, srv) : onlyHere()),
  };

  const options = {
    port,
    hostname: '127.0.0.1',
    // a voice command answers once transcribed and read: with Whisper on a CPU that can take longer than Bun's 10 s
    idleTimeout: 120,
    development: development && { hmr: true, console: true },
    routes: guarded(
      {
        ...pageRoutes(),
        ...accessRoutes(x),
        ...appRoutes(x),
        ...ownerSettingsRoutes(x),
        ...siteRoutes(x),
        ...setupRoutes(x),
        ...demoSettingsRoutes(x),
        ...configRoutes(x),
        ...canvasRoutes(x),
        ...fileRoutes(x),
        ...talkRoutes(x),
        ...voiceRoutes(x),
      },
      gate,
    ),
    fetch: (req: Request, srv: Bun.Server<Socket>) => refusal(req, access.hosts()) ?? access.admit(req, srv, '') ?? notFound(),
    websocket: pages.websocket,
  };
  const server = Bun.serve(options);
  serving(server, access.owner);
  // another VPN's address: the same routes there too, in plain HTTP
  let other: Bun.Server<Socket> | null = null;
  void access
    .start(server.port!, (address) => {
      other?.stop(true);
      other = address ? Bun.serve({ ...options, hostname: address, port: server.port! }) : null;
    }, (card) => appOf(() => canvases.all().find((c) => c.board.item(card)), card))
    .then(() => {
      const address = access.address();
      if (address) console.log(`Obeya: other devices reach it at ${address}`);
    });
  return server;
}

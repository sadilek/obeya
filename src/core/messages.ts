// What the server says to the owner, in German and English (two tables of one shape, like the UI's
// strings in src/ui/strings.ts): the lines it writes into a card's log, the questions it puts to
// the owner, the Coordinator's own confirmations and what it speaks. A line goes into the log in
// the language that applies when it is written and stays so.

import type { Language } from './locale';
import type { Awaited, AwaitedState, Snooze } from './types';

/** `items` as one says them: "A, B and C". */
const listed = (items: string[], and: string) => (items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} ${and} ${items.at(-1)}`);

/** What a worker pauses for: Obeya restarting, Obeya stopping, or only its repository's agents restarting (a change to its configuration). */
export type Pause = 'restart' | 'stop' | 'repo';

/**
 * Labels of the UI's buttons and settings that the server's lines and prompts name. The UI's table
 * (src/ui/strings.ts) takes them from here, since the server cannot import it, so a renamed button
 * is renamed where the log and the agents name it too.
 */
const deLabels = {
  /** The card's button that approves work past the pull request, straight onto the main branch. */
  approveDirect: 'Direkt auf main',
  /** An answer's button that has it told as a walkthrough. */
  walkthrough: 'Als Walkthrough zeigen',
  /** An idea's brief, and the idea's buttons. */
  brief: 'Stand der Idee',
  prototype: 'Prototyp bauen lassen',
  splitOff: 'Teilaufgabe abtrennen',
  /** A proposal's buttons. */
  accept: 'Übernehmen und starten',
  acceptIdea: 'Übernehmen und besprechen',
  acceptAsIdea: 'Als Idee besprechen',
  /** A demo's sharing buttons. */
  share: 'Teilen',
  reshare: 'Erneut teilen',
  replace: 'Auf der Seite ersetzen',
  add: 'Zur Seite dazunehmen',
  unshare: 'Nicht mehr teilen',
  /** The settings of a repository the work retrospective may propose a value for (`PROPOSED_SETTINGS`). */
  settings: { checks: 'Prüfungen', setup: 'Einrichten', softPaths: 'Weiche Pfade', run: 'So läuft die App' },
};

const enLabels: typeof deLabels = {
  approveDirect: 'Straight to main',
  walkthrough: 'Show as walkthrough',
  brief: 'Where the idea stands',
  prototype: 'Have a prototype built',
  splitOff: 'Split off a task',
  accept: 'Accept and start',
  acceptIdea: 'Accept and discuss',
  acceptAsIdea: 'Discuss as an idea',
  share: 'Share',
  reshare: 'Share again',
  replace: 'Replace on the page',
  add: 'Add to the page',
  unshare: 'Stop sharing',
  settings: { checks: 'Checks', setup: 'Setup', softPaths: 'Soft paths', run: 'How to run the app' },
};

const de = {
  /** A time in the owner's words: „um 14:40“, or „am 7.10. um 14:40“ on another day. */
  when: (at: number) => {
    const d = new Date(at);
    const time = `um ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`;
    return d.toDateString() === new Date().toDateString() ? time : `am ${d.getDate()}.${d.getMonth() + 1}. ${time}`;
  },
  /** A day and time in the owner's words, the year only when it is not this one: „Fr 31.10., 08:00“. */
  at: (at: number) => {
    const d = new Date(at);
    const day = d.toLocaleDateString('de-DE', { weekday: 'short' }).replace(/\.$/, '');
    const year = d.getFullYear() === new Date().getFullYear() ? '' : String(d.getFullYear());
    return `${day} ${d.getDate()}.${d.getMonth() + 1}.${year}, ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })}`;
  },
  /** A title as the text around it quotes it. */
  quote: (s: string) => `„${s}“`,
  labels: deLabels,
  /** The marker of a question with several answers allowed, after its text in the log. */
  multiple: 'Mehrfachauswahl',
  /** The headings of a taken proposal's questions in its text. */
  decided: 'Entschieden',
  openQuestions: 'Offene Fragen',
  /** Whisper's words to expect, before the titles on the canvas. */
  vocabulary: 'Obeya, Aufgabe, Folgeaufgabe, Karte, Workstream, Idee, Prototyp, parken, Demo, freigeben, Pull Request, Agent.',
  /** What Obeya says in the conversation mode in words of its own (converse.ts), and the panel shows. */
  converse: {
    greeting: 'Ich höre zu.',
    /** Where an answer is slow in coming. */
    bridge: 'Moment.',
    toAgent: 'Ist weitergegeben.',
    toObeya: 'Moment, ich kümmere mich darum.',
    /** The same, with `n` screenshots of the field. */
    toAgentWith: (n: number) => `Ist weitergegeben, mit ${n === 1 ? 'dem Screenshot' : n === 2 ? 'beiden Screenshots' : `den ${n} Screenshots`}.`,
    toObeyaWith: (n: number) => `Ich kümmere mich darum, mit ${n === 1 ? 'dem Screenshot' : n === 2 ? 'beiden Screenshots' : `den ${n} Screenshots`}.`,
    which: 'Welche Karte meinst du?',
    /** A canvas the owner named that does not run, with those that do (their names). */
    whichCanvas: (names: string[]) => (names.length ? `Welche Leinwand meinst du? Es gibt ${listed(names.map((n) => `„${n}“`), 'und')}.` : 'Es gibt keine andere Leinwand.'),
    undone: 'Ist zurückgenommen.',
    nothingToUndo: 'Da gibt es nichts mehr zurückzunehmen.',
    left: 'Gut, ich lasse es.',
    /** Said to a yes, as it begins to happen. */
    agreed: 'Gut, mache ich.',
    failed: 'Das ging leider nicht.',
    again: 'Das hat gerade nicht geklappt, sag es bitte noch einmal.',
    limit: 'Die Nutzungslimits aller Modelle, die antworten können, sind erreicht. Ich schalte den Gesprächsmodus aus.',
    changed: (title: string) => `An „${title}“ hat sich gerade etwas geändert, deshalb habe ich nichts getan.`,
    /** The question before approving, stopping or deleting, what is said once it is done, and why it cannot be. */
    ask: {
      approve: (t: string) => `Soll ich „${t}“ wirklich freigeben?`,
      stop: (t: string) => `Soll ich „${t}“ wirklich stoppen?`,
      delete: (t: string) => `Soll ich „${t}“ wirklich löschen?`,
      dismiss: (t: string) => `Soll ich den Vorschlag „${t}“ wirklich ablehnen?`,
      discard: (t: string) => `Soll ich den Prototyp „${t}“ wirklich wegwerfen?`,
      drop: (t: string) => `Soll ich die Idee „${t}“ wirklich verwerfen?`,
      merge: (t: string, of: string[]) => `Soll ich ${of.map((x) => `„${x}“`).join(' und ')} wirklich zu „${t}“ zusammenlegen?`,
      configure: (deletes: string[]) => (deletes.length ? `Soll ich die Konfiguration wirklich ändern und dabei die Leinwand ${deletes.map((x) => `„${x}“`).join(' und ')} löschen?` : 'Soll ich die Konfiguration wirklich ändern?'),
      errand: (t: string) => `Soll ich das jetzt machen: ${t}?`,
      waitFor: (t: string, then: string) => `Soll ich wirklich auf „${t}“ warten und dann Folgendes tun: ${then}?`,
      other: 'Soll ich das wirklich tun?',
    },
    /** Said where it is plain which card the owner approves: it is, unless they take it back. */
    approving: (t: string) => `Ich gebe „${t}“ frei.`,
    done: { approve: (t: string) => `„${t}“ ist freigegeben.`, stop: (t: string) => `„${t}“ ist gestoppt.`, delete: (t: string) => `„${t}“ ist gelöscht.` },
    refused: {
      approve: (t: string) => `„${t}“ wartet gerade nicht auf deine Freigabe.`,
      stop: (t: string) => `An „${t}“ arbeitet gerade niemand.`,
      delete: (t: string) => `„${t}“ kann ich nicht löschen, daran wurde schon gearbeitet.`,
    },
  },
  voice: {
    notUnderstood: 'Das habe ich nicht verstanden.',
    nothingHeard: 'Ich habe nichts gehört.',
    couldNotRead: (why: string) => `Ich konnte das nicht lesen. ${why}`,
    cloudFailed: (service: string, why: string) => `${service} hat die Aufnahme nicht erkannt (${why}).`,
    /** An order from words said aloud that needs a spoken yes, with no conversation running to ask for it. */
    needsYes: (confirm: string) => `Nicht ausgeführt, dafür fehlt dein „Ja“: ${confirm} Sag es im Gesprächsmodus noch einmal oder klick es auf der Karte an.`,
    /** Installing the skill for agents outside Obeya did not work, or found no harness to install it for. */
    outsideSkillFailed: (why: string) => `Der Skill für Agenten außerhalb von Obeya ließ sich nicht überall installieren (${why}).`,
    outsideSkillNone: 'Der Skill ist nirgends installiert: Auf diesem Rechner ist weder Claude Code noch Codex, Gemini oder OpenCode.',
    interrupted: 'Obeya startete neu, bevor ich das gelesen hatte. Bitte noch einmal.',
    /** The usage limit keeps the Coordinator from reading the words: it reads them by itself once it lifts. */
    held: (when: string) => `Das Nutzungslimit ist erreicht. Ich lese das ${when} von selbst.`,
    /** An outage keeps the Coordinator from reading the words: it reads them by itself when it tries again. */
    heldOutage: (when: string) => `Claude ist gerade nicht erreichbar, meist eine Störung bei Anthropic (status.claude.com). Ich lese das ${when} von selbst.`,
    undone: 'Zurückgenommen.',
    /** The first line of a card the owner's spoken words made, said to Obeya or dictated into a field. */
    createdSpoken: 'Per Sprache angelegt.',
    /** The first line of a card Obeya made from typed words, or from a step it took up without new ones. */
    created: 'Von Obeya angelegt.',
    /** On the task Obeya merged others into: which, by their titles. */
    merged: (titles: string[]) => `Zusammengeführt mit ${titles.map((t) => `„${t}“`).join(', ')}.`,
  },
  failure: {
    notLoggedIn: 'Claude ist auf diesem Rechner nicht angemeldet: im Terminal „claude“ starten und „/login“ ausführen.',
    /** Codex lost its login on `host` (null: this machine); the card's error line offers to log in again. */
    codexNotLoggedIn: (host: string | null) => `Codex ist ${host ? `auf ${host}` : 'auf diesem Rechner'} nicht mehr angemeldet: „Bei Codex anmelden“ in der Meldung auf der Karte.`,
    /** Gemini lost its login on this machine; the card's error line offers to log in again in a terminal. */
    geminiNotLoggedIn: (host: string | null) => `Gemini ist ${host ? `auf ${host}` : 'auf diesem Rechner'} nicht mehr angemeldet: „Erneut anmelden“ in der Meldung auf der Karte.`,
    session: (message: string) => `Die Sitzung des Agenten brach mit einem Fehler ab: ${message}`,
    /** The Claude API could not be reached or did not serve the request (`claudeUnreachable`): Claude Code's own words in brackets. */
    unreachable: (message: string) => `Claude ist gerade nicht erreichbar (${message}). Meist ist das eine Störung bei Anthropic, die status.claude.com zeigt, kein Fehler deiner Einrichtung.`,
  },
  answer: {
    failed: (why: string) => `Ich konnte die Frage nicht beantworten (${why}).`,
    /** On the card the question was asked on: the usage limit stopped the look-up, which goes on by itself. */
    limited: (when: string) => `Das Nutzungslimit ist erreicht. Obeya schlägt das ${when} von selbst nach.`,
    /** On the card the question was asked on: an outage stopped the look-up, which Obeya tries again by itself. */
    unreachable: (when: string) => `Claude ist gerade nicht erreichbar, meist eine Störung bei Anthropic (status.claude.com). Obeya schlägt das ${when} von selbst nach.`,
    /** The same for an errand: something small Obeya does at once, without a task. */
    errandFailed: (why: string) => `Das hat nicht geklappt (${why}). Ob schon etwas davon passiert ist, weiß ich nicht.`,
    errandLimited: (when: string) => `Das Nutzungslimit ist erreicht. Obeya erledigt das ${when} von selbst.`,
    errandUnreachable: (when: string) => `Claude ist gerade nicht erreichbar, meist eine Störung bei Anthropic (status.claude.com). Obeya erledigt das ${when} von selbst.`,
    asIdea: 'Als Idee weiter besprochen.',
    asTask: 'Als Aufgabe gestartet: Der Agent beginnt mit diesem Verlauf.',
    /** "Show as walkthrough": the owner's words, as the button says, and Obeya's reply. */
    walkthroughAsked: deLabels.walkthrough,
    walkthroughReply: 'Ich erzähle die Antwort als Walkthrough.',
  },
  tool: {
    read: (file: string) => `Liest ${file}`,
    edit: (file: string) => `Ändert ${file}`,
    write: (file: string) => `Schreibt ${file}`,
    grep: (pattern: string) => `Sucht „${pattern}“`,
    glob: (pattern: string) => `Sucht Dateien ${pattern}`,
    webSearch: (query: string) => `Sucht im Web nach „${query}“`,
    webFetch: (url: string) => `Ruft ${url} ab`,
    todo: 'Plant die nächsten Schritte',
  },
  worker: {
    restarted: (earlier: string) => `Von vorn gestartet. ${earlier}`,
    newSession: (earlier: string) => `Neue Sitzung. ${earlier}`,
    earlierRun: (session: string) => `Der frühere Lauf (Sitzung ${session}) bleibt für die Arbeitsrückschau erhalten.`,
    started: (branch: string) => `Agent gestartet auf ${branch}.`,
    /** A review card started: its worker reviews the contributor's pull request. */
    reviewStarted: (n: number, author: string) => `Agent gestartet: Er prüft PR #${n} von ${author}.`,
    /** The worker sent the owner's change request to the contributor as a review on the PR. */
    changesRequested: (n: number, author: string) => `Änderungswunsch als Review-Kommentar an PR #${n}. Wartet auf ${author}.`,
    /** On the owner's approval, Obeya pushed the worker's own commits onto the contributor's PR and posted their text, with a request to them or without. */
    pushedHeld: (n: number, commits: number, author?: string, uncommented?: boolean) =>
      `${commits === 1 ? '1 Commit' : `${commits} Commits`} auf den Branch von PR #${n} gepusht${author ? ` und mit dem Änderungswunsch an ${author} geschickt. Wartet auf ${author}.` : uncommented ? ', ohne Kommentar.' : ' und kommentiert.'}`,
    /** The worker's own commits could not go onto the PR's branch. */
    pushRefused: (reason: string) => `Nicht gepusht: ${reason}`,
    /** The contributor pushed after the handover: the worker's own commits are not pushed, posted or merged. */
    heldMoved: (head: string) => `Nicht gepusht: Der PR steht seit der Übergabe auf einem anderen Stand (${head}). Der Agent setzt seine Commits darauf und prüft das Neue.`,
    /** Pushed, but the forge refused the text that goes with it. */
    postFailed: (reason: string) => `Gepusht, aber der Text dazu ließ sich nicht posten: ${reason}`,
    /** The owner rewrote the text that goes onto the PR with the approval of the worker's own changes. */
    heldEdited: (n: number) => `Text für PR #${n} bearbeitet.`,
    heldRemoved: (n: number) => `Text für PR #${n} entfernt: Die Commits gehen ohne Kommentar an den PR.`,
    /** Approving a review card: Obeya merges the PR. */
    approvedMerge: (n: number) => `Freigegeben. Obeya mergt PR #${n}.`,
    mergedContribution: (n: number) => `PR #${n} gemergt. Live.`,
    /** The contributor pushed after the handover: the approval does not merge a head the worker has not reviewed. */
    unreviewedHead: (head: string) => `Nicht gemergt: Der PR steht seit der Übergabe auf einem anderen Stand (${head}). Der Agent prüft ihn.`,
    /** The forge refused the merge of a review card's PR. */
    mergeRefused: (reason: string) => `Nicht gemergt: ${reason}`,
    /** The approved PR conflicts with main: the worker resolves the conflict on its branch, and its next handover is merged without a new approval. */
    mergeConflict: (n: number) => `Nicht gemergt: PR #${n} hat einen Konflikt mit main. Der Agent löst ihn, danach mergt Obeya ohne neue Freigabe.`,
    /** The same, where the contributor allows no edits by maintainers: only they can resolve it. */
    mergeConflictNoEdits: (n: number, author: string) => `Nicht gemergt: PR #${n} hat einen Konflikt mit main, und ${author} erlaubt keine Änderungen durch Maintainer. Der Agent schreibt den Konflikt als Befund für ${author} auf.`,
    /** The worker handed over again after a conflict, without anything new for the PR: the owner decides. */
    conflictUnresolved: (n: number) => `Nicht gemergt: PR #${n} hat weiter einen Konflikt mit main, und der Agent hat keine Lösung übergeben.`,
    /** The worker resolved the conflict and handed over: Obeya merges on the approval given before. */
    mergingResolved: (n: number) => `Konflikt gelöst. Obeya mergt PR #${n}.`,
    /** The card's status line while Obeya merges a review card's PR on an approval given before. */
    mergingPr: (n: number) => `Mergt PR #${n}`,
    /** Where work lands on the local main: the merge on the forge was pulled into it. */
    pulledMain: (commit: string) => `main aus dem Remote geholt (${commit}).`,
    pullFailed: (reason: string) => `main ließ sich nach dem Merge nicht holen: ${reason}. Bitte selbst holen (git pull).`,
    /** Before a review card's merge: the local main's unpushed commits collide with the PR, which the owner had not been shown yet. */
    clashFound: (n: number, subject: string, card?: string) =>
      `Nicht gemergt: PR #${n} kollidiert mit einem ungepushten Commit auf main („${subject}“${card ? ` von „${card}“` : ''}). Erst main pushen, oder trotzdem mergen: Dann löst ein Agent den Konflikt auf main.`,
    /** After the merge, pulling it into the local main stopped on a conflict, and a card's agent resolves it. */
    pullStopped: (subject: string, card: string | null) =>
      `main ließ sich nach dem Merge nicht holen: Konflikt mit dem ungepushten Commit „${subject}“. Main ist unverändert. ${card ? `Der Agent von „${card}“ löst den Konflikt auf.` : 'Der Agent dieser Karte löst den Konflikt auf.'}`,
    /** On the card whose agent resolves the conflict. */
    resolvingPull: (n: number, subject: string) => `Der Merge von PR #${n} kollidiert mit dem ungepushten Commit „${subject}“ auf main. Der Agent setzt main neu auf und löst den Konflikt.`,
    resolvingStatus: (n: number) => `Löst den Konflikt mit PR #${n} auf main`,
    resolvedPull: (n: number, commit: string) => `Konflikt mit PR #${n} gelöst: main neu aufgesetzt (${commit}).`,
    /** The pull stopped on a conflict, and no agent resolves it (none could take it, or it gave up). */
    pullUnresolved: (subject: string, files: string, why: string) =>
      `main ließ sich nach dem Merge nicht holen: Konflikt mit dem ungepushten Commit „${subject}“ in ${files}. ${why} Bitte selbst holen (git pull) und den Konflikt lösen.`,
    noResolver: 'Kein Agent konnte ihn übernehmen.',
    pushedMain: (commit: string, n: number) => `main gepusht (${commit}). Der Agent dieser Karte bringt PR #${n} auf den neuen Stand.`,
    pushFailed: (reason: string) => `main ließ sich nicht pushen: ${reason}`,
    resolverGaveUp: 'Der Agent hat ihn nicht gelöst.',
    contributionClosedQuestion: 'Der Pull Request wurde ohne Merge geschlossen. Kann die Karte weg?',
    closeCard: 'Ja, Karte schließen',
    /** What the owner decided for a finding of a review card, as their message shows it. */
    findingDecided: (id: number, title: string, what: string) => `Befund ${id} „${title}“: ${what}`,
    findingTo: (author: string) => `an ${author}`,
    findingSelf: 'selbst ändern',
    findingLater: 'als Folgeaufgabe',
    findingDrop: 'ignorieren',
    findingTask: (n: number, url: string) => `Aus dem Review von PR #${n}: ${url}`,
    findingTaskMade: (n: number) => `Als Folgeaufgabe aus dem Review von PR #${n} angelegt.`,
    keepCard: 'Nein, behalten',
    laterInConversation: 'Danach im Gespräch:',
    approvedPr: 'Freigegeben. Der Agent öffnet den Pull Request.',
    adopted: (branch: string) => `Arbeitet auf dem Branch ${branch} weiter.`,
    notAdopted: (branch: string, why: string) => `Nicht auf ${branch} gestartet: ${why}`,
    branchOpened: (branch: string) => `Auf ${branch} arbeitet schon diese Karte.`,
    adoptedPr: (n: number, branch: string) => `Aufgabe auf ${branch}, dem Branch von PR #${n}, gestartet.`,
    goOnWith: (n: number, url: string) => `Weiter an PR #${n}: ${url}`,
    adoptedStarted: (branch: string, commit: string, diverged?: boolean) =>
      `Startet auf ${branch} (${commit}).${diverged ? ` Der lokale ${branch} und der auf origin haben jeweils eigene Commits; Obeya nimmt den lokalen.` : ''}`,
    approvedPushed: (branch: string, pr: string) => `Freigegeben und auf ${branch} gepusht, den Branch von PR ${pr}.`,
    approvedFollows: (prs: string[]) =>
      prs.length > 1 ? `Freigegeben. Vom Branch landet nichts; die Karte verfolgt die PRs ${prs.join(', ')}, bis alle gemergt sind.` : `Freigegeben. Vom Branch landet nichts; die Karte verfolgt PR ${prs[0]}, bis er gemergt ist.`,
    approvedDirect: 'Freigegeben und direkt auf main gepusht.',
    approveAfterReply: (how: 'approve' | 'direct' | 'push'): string =>
      how === 'direct'
        ? 'Direkt auf main pushen, sobald die Antwort da ist; fragt der Agent noch etwas, wird nicht gepusht.'
        : how === 'push'
          ? 'Die Änderungen pushen, sobald die Antwort da ist; fragt der Agent noch etwas, wird nicht gepusht.'
          : 'Freigeben, sobald die Antwort da ist; fragt der Agent noch etwas, wird nicht freigegeben.',
    unapproved: (push: boolean): string => (push ? 'Doch nicht pushen.' : 'Doch nicht freigeben.'),
    notApproved: (how: 'approve' | 'direct' | 'push', why: 'question' | 'noReply' | 'unhanded') =>
      `${how === 'approve' ? 'Nicht freigegeben' : 'Nicht gepusht'}: ${why === 'question' ? 'Der Agent hat noch eine Frage.' : why === 'unhanded' ? 'Der Agent hat die Arbeit geändert, ohne sie neu zu übergeben.' : 'Die Antwort kam nicht zustande.'}`,
    landedDirect: 'Nach der Freigabe direkt auf main gepusht.',
    approvedMain: 'Freigegeben und auf main.',
    landedMain: 'Nach der Freigabe auf main gelandet.',
    pushedLanded: (branch: string, commit: string) => `Zu origin/${branch} gepusht (${commit}).`,
    pushedBase: (branch: string) => `origin hatte noch keinen Branch ${branch}: Obeya hat ${branch} dorthin gepusht, als Basis für den Pull Request.`,
    baseRefused: (branch: string, why: string) => `origin hat noch keinen Branch ${branch}, und der Push dorthin wurde abgelehnt: ${why}. Der Pull Request braucht ihn als Basis.`,
    approvedUpstream: (into: string, name: string) => `Freigegeben: auf ${into} und als Pull Request an ${name}.`,
    upstreamClosedQuestion: (name: string, into: string) => `${name} hat den Pull Request geschlossen, ohne ihn zu mergen. Die Arbeit ist auf ${into}. Wie geht es weiter?`,
    keepOnMain: (into: string) => `Nur auf ${into} behalten`,
    keptOnMain: (into: string) => `Der Pull Request bleibt geschlossen; die Arbeit bleibt auf ${into}. Live.`,
    upstreamStarted: (name: string, branch: string, commit: string, mirror?: UpstreamMirror) =>
      [
        `Startet auf dem neuesten ${branch} von ${name} (${commit}).`,
        mirror?.updated ? `Der lokale ${branch} ist jetzt auf diesem Stand.` : '',
        mirror?.diverged ? `Der lokale ${branch} hat eigene Commits; Obeya hat ihn so gelassen.` : '',
        mirror?.checkedOut ? `Der lokale ${branch} ist ausgecheckt; Obeya hat ihn so gelassen.` : '',
        mirror?.pushed ? `origin/${branch} ist jetzt auch auf diesem Stand.` : '',
        mirror?.pushProblem ? `origin hat den Push von ${branch} abgelehnt: ${mirror.pushProblem}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    landedPushRefused: (branch: string, reason: string) => `Gelandet, aber origin hat den Push von ${branch} abgelehnt: ${reason}. ${branch} auf origin bleibt zurück; die nächste Landung pusht wieder.`,
    landedPushMoved: (branch: string) => `Gelandet, aber nicht zu origin gepusht: ${branch} hat dort Commits, die hier fehlen, und Obeya pusht nie erzwungen. ${branch} auf origin bleibt zurück.`,
    switchedToMain: (branch: string | null, commit: string) =>
      branch ? `Der Obeya-Checkout stand auf dem Branch ${branch}. Obeya hat ihn zum Landen auf main gewechselt; ${branch} bleibt, wie er war.` : `Der Obeya-Checkout stand auf keinem Branch (${commit}). Obeya hat ihn zum Landen auf main gewechselt.`,
    approvedUnchanged: 'Freigegeben. Ohne Änderung am Code gibt es nichts zu landen: erledigt.',
    doneUnchanged: 'Ohne Änderung am Code abgeschlossen: erledigt.',
    startedInFolder: 'Agent gestartet im Ordner.',
    approvedFolder: 'Freigegeben. Die Änderungen bleiben im Ordner: erledigt.',
    /** What „Änderungen verwerfen“ did in a folder without git. */
    undone: (n: number) => (n === 1 ? 'Änderungen verworfen: 1 Datei zurückgesetzt.' : `Änderungen verworfen: ${n} Dateien zurückgesetzt.`),
    undoChangedSince: (files: string) => `Seitdem von jemand anderem geändert, daher gelassen: ${files}.`,
    undoLost: (files: string) => `Nicht rückgängig zu machen, keine Kopie von vorher: ${files}.`,
    undoShared: (files: string) => `Zugleich mit einer anderen Karte geändert, daher gelassen: ${files}.`,
    prototypeDiscarded: 'Verworfen; der Code ist weg, Demo und Log bleiben im Archiv.',
    prototypeBuiltInto: (workstream: string) => `Gebaut: Workstream ${workstream} wird auf diesem Prototyp gebaut.`,
    prototypeBuilt: (idea: string) => `Gebaut: Die Idee „${idea}“ wird auf diesem Prototyp gebaut.`,
    prototypeDiscardedOnIdea: (title: string) => `Prototyp „${title}“ verworfen; er liegt mit seiner Demo im Archiv.`,
    merged: 'Pull Request gemergt. Live.',
    /** A workstream in its pull request whose box the plan doc on the default branch ticks off, though the pull request's watcher saw no merge. */
    mergedTicked: 'Im Plan-Doc auf dem Hauptbranch abgehakt: Pull Request gilt als gemergt. Live.',
    /** A workstream no worker was on (stopped) is ticked off in its plan doc: its workspace goes back to the pool. */
    tickedFreed: 'Im Plan-Doc abgehakt: Workspace freigegeben.',
    /** A workstream no worker was on (stopped) is no longer in the plan doc on the default branch: its workspace goes back to the pool. */
    goneFreed: 'Nicht mehr im Plan-Doc auf dem Hauptbranch: Workspace freigegeben.',
    /** The card's workspace left the pool, its folder moved or deleted by hand; a card at work is planned again. */
    workspaceGone: (path: string, then: 'planned' | 'start' | 'agent') =>
      `Den Workspace ${path} gibt es nicht mehr: freigegeben${then === 'planned' ? ', die Karte ist wieder geplant' : ''}. ${then === 'agent' ? 'Ihr Agent nimmt einen neuen auf ihrem Branch, sobald etwas für ihn kommt.' : 'Der nächste Start nimmt einen anderen.'}`,
    prClosed: 'Pull Request ohne Merge geschlossen.',
    prStillClosed: 'Der Pull Request ist weiter geschlossen und nicht gemergt.',
    /** Taking back the owner's approval (design: Taking back an approval). */
    revoking: 'Nimmt die Freigabe zurück …',
    revokedApproval: 'Freigabe zurückgenommen: Die nächste Übergabe wartet wieder auf dich, statt von selbst zu landen.',
    revokedPr: (prs: string[]) =>
      prs.length ? `Freigabe zurückgenommen: ${prs.length > 1 ? `Pull Requests ${prs.join(', ')}` : `Pull Request ${prs[0]}`} ohne Merge geschlossen. Die Aufgabe wartet wieder auf dich.` : 'Freigabe zurückgenommen, bevor der Pull Request offen war. Die Aufgabe wartet wieder auf dich.',
    reverted: (commit: string) => `Freigabe zurückgenommen: auf main rückgängig gemacht (${commit}). Die Arbeit liegt wieder auf dem Branch der Aufgabe und wartet auf dich.`,
    rollbackOpened: (n: number, of: number) => `Freigabe zurückgenommen: Rollback-PR #${n} macht PR #${of} rückgängig. Obeya mergt ihn, sobald er bereit ist; danach wartet die Aufgabe wieder auf dich.`,
    rolledBack: (n: number) => `Rollback-PR #${n} gemergt: Die Arbeit ist von main runter und liegt wieder auf dem Branch der Aufgabe. Die Aufgabe wartet auf dich.`,
    rollbackClosed: (n: number) => `Rollback-PR #${n} ohne Merge geschlossen: Die Arbeit bleibt auf main, die Aufgabe ist wieder live.`,
    notReapplied: 'Die Arbeit ließ sich nicht wieder auf den Branch legen, weil sich main seither geändert hat. Der Agent holt sie zurück und übergibt neu.',
    revokeFailed: (why: string) => `Freigabe nicht zurückgenommen: ${why}`,
    revokeNoWorkspace: 'Kein Workspace frei. Sobald einer frei ist, nochmal versuchen.',
    revokeLanding: 'Die Arbeit landet gerade mit der noch geltenden Freigabe.',
    revokeCutOff: 'Obeya wurde dabei beendet; main ist unverändert. Bitte nochmal versuchen.',
    revokedAfterRestart: 'Freigabe zurückgenommen: Die Arbeit ist von main runter und liegt wieder auf dem Branch der Aufgabe. Die Aufgabe wartet auf dich.',
    prClosedQuestion: 'Der Pull Request wurde geschlossen, ohne gemergt zu werden. Wie geht es weiter?',
    elsewhereClosedQuestion: 'Der Pull Request im anderen Repository wurde geschlossen, ohne gemergt zu werden. Die Arbeit ist auf main. Wie geht es weiter?',
    reopen: 'Neu eröffnen',
    discardWork: 'Die Arbeit verwerfen',
    stopped: 'Gestoppt.',
    /** The owner took the card's clone from it for a card waiting for one (the Workspaces list). */
    evicting: 'Gibt den Workspace ab …',
    evicted: (path: string) =>
      `Workspace entzogen: ${path} geht an eine wartende Aufgabe. Nicht committete Arbeit liegt als Commit auf dem Branch; beim nächsten Start ist sie wieder da, als nicht committete Änderungen.`,
    evictFailed: (why: string) => `Der Workspace ließ sich nicht abgeben (${why}); die Aufgabe ist gestoppt und behält ihn.`,
    /** The archive took the stopped card with its clone while its repository did not run; now that it runs, the clone is free again. */
    archivedFreed: (path: string) =>
      `Workspace zurückgegeben: Das Repository läuft wieder, und die Aufgabe ist archiviert. Ihr Branch bleibt in ${path}, nicht committete Arbeit als Commit darauf; beim nächsten Start ist sie wieder da, als nicht committete Änderungen.`,
    /** The owner paused the worker at a safe point: it brings its work there first. */
    pausing: 'Hält an, sobald die Arbeit an einem sicheren Punkt ist.',
    /** The owner paused the worker, and let it go on again. */
    pausedByOwner: 'Pausiert.',
    resumedByOwner: 'Weiter.',
    /** The card was snoozed until a time (`at`, or `awaits`), with what its agent does then. */
    snoozed: (at: string, why?: string) => `Zurückgestellt bis ${at}${why ? ` · ${why}` : ''}`,
    /** Until when a worker waits on another card: until it is done or waits for the owner, and at the latest when, if it gave a time. */
    awaits: (title: string, state: AwaitedState, at?: string) => `„${title}“ ${state === 'done' ? 'erledigt ist' : 'auf dich wartet'}${at ? `, spätestens ${at}` : ''}`,
    /** Until when a review card waits for its contributor to write on the pull request or push, and at the latest when, if it has a time too. */
    contributorNext: (author: string, at?: string) => `${author} sich meldet${at ? `, spätestens ${at}` : ''}`,
    /** It woke from a snooze, and why (`wokeWhy`). Until 2026-10-17 the line said who had snoozed it: „Wieder da (vom Agenten zurückgestellt)“. */
    woke: (why: string) => `Wieder da: ${why}`,
    wokeWhy: {
      time: 'Zeitpunkt erreicht',
      owner: 'von dir zurückgeholt',
      /** Obeya had something for an agent that snoozed itself (a review, the landing, a failed check). */
      news: 'Neues für den Agenten',
      needsYou: 'die Karte braucht dich',
      /** What became of the card the agent waited on. */
      card: (title: string, met: Awaited, state: AwaitedState) =>
        `„${title}“ ${{ reached: state === 'done' ? 'ist erledigt' : 'wartet auf dich', gone: 'ist nicht mehr da', archived: 'ist archiviert', stopped: 'wurde gestoppt', dropped: 'wurde verworfen' }[met]}`,
    },
    parked: 'App im Workspace gestoppt, solange die Karte wartet. Der Agent startet sie wieder, wenn er sie braucht.',
    parkKept: 'Die App im Workspace läuft weiter, während die Karte wartet: Sie hält Daten, die bleiben sollen. Soll sie trotzdem gestoppt werden, sag es dem Agenten.',
    parkRefused: {
      changed: 'Die App im Workspace läuft weiter, während die Karte wartet: Das Programm, das sie stoppt, ist hier nicht das, dem du vertraut hast, deshalb führt Obeya es nicht selbst aus. Soll die App gestoppt werden, sag es dem Agenten.',
      open: 'Die App im Workspace läuft weiter, während die Karte wartet: Auf diesem Rechner kann Obeya nicht verhindern, dass das Programm, das sie stoppt, Dateien außerhalb des Workspace ändert. Soll die App gestoppt werden, sag es dem Agenten.',
    },
    parkFailed: (output: string) => `Die App im Workspace zu stoppen, ist fehlgeschlagen: ${output}`,
    /** The page the owner's browser gets for a card whose app no longer runs. */
    appGone: 'Die App dieser Karte läuft nicht mehr. Soll der Agent sie wieder starten, sag es ihm auf der Karte.',
    /** The page another device gets for a card's app that Obeya could not make reachable for it. */
    appUnreachable: (why: string) => `Die App dieser Karte läuft, aber Obeya konnte sie für dieses Gerät nicht erreichbar machen: ${why}`,
    stoppedPrOpen: (n: number) => `Gestoppt. Pull Request #${n} bleibt offen.`,
    restartDue: (pause: Pause) =>
      `${pause === 'stop' ? 'Beenden von Obeya' : pause === 'repo' ? 'Neustart der Agenten dieses Repositorys' : 'Neustart von Obeya'} angekündigt; der Agent pausiert beim nächsten sicheren Punkt.`,
    restartWaits: (pause: Pause): string =>
      pause === 'stop'
        ? 'Obeya wartet auf das Beenden; der Agent macht weiter, wenn Obeya wieder läuft.'
        : pause === 'repo'
          ? 'Obeya wartet, um die Agenten dieses Repositorys neu zu starten; der Agent macht danach weiter.'
          : 'Obeya wartet auf einen Neustart; der Agent macht danach weiter.',
    restartStillDue: (pause: Pause) => `Der Agent ist vor dem ${pause === 'stop' ? 'Beenden' : 'Neustart'} wieder aufgewacht; Obeya sagt ihm, dass ${pause === 'stop' ? 'das Beenden' : 'der Neustart'} noch auf ihn wartet.`,
    limitResumes: (when: string) => `Der Agent arbeitet ${when} automatisch weiter.`,
    limitRetries: (when: string) => `Obeya versucht es ${when} noch einmal.`,
    /** After `failure.unreachable`: an outage stopped the turn, which Obeya tries again until it gets through. */
    outageRetries: (when: string) => `Obeya versucht es ${when} wieder und danach weiter von selbst, bis Claude antwortet.`,
    paused: (pause: Pause): string => (pause === 'stop' ? 'Pausiert, bis Obeya wieder läuft.' : pause === 'repo' ? 'Pausiert bis zum Neustart der Agenten dieses Repositorys.' : 'Pausiert bis zum Neustart von Obeya.'),
    hostLost: (host: string) => `Die Verbindung zu ${host} ist weg; der Agent macht weiter, sobald ${host} wieder erreichbar ist.`,
    hostBack: (host: string) => `${host} ist wieder erreichbar; der Agent macht weiter.`,
    stalled: 'Der Agent hat angehalten, ohne fertig zu sein.',
    unanswered: 'Der Agent hat aufgehört, ohne auf deine Nachricht zu antworten. Schreib noch einmal, dann macht er weiter.',
    prNotOpened: (reason: string) => `${reason} Der Pull Request ist noch nicht offen.`,
    remainsUndone: (reason: string) => `${reason} Was nach der Landung noch zu tun war, ist nicht erledigt; „Stoppen“ schließt die Karte ohne den Rest ab.`,
    tryAgain: 'Nochmal versuchen',
    sessionEnded: (reason: string) => `${reason} „Nochmal versuchen“ setzt den Agenten mit seiner bisherigen Unterhaltung fort; „Stoppen“ und dann „Neu starten“ beginnt eine neue Sitzung auf dem Branch der Aufgabe.`,
    /** A tool call refused without asking anyone: what it was, who refused it, and their words when they gave any. */
    denied: (what: string, by: string, reason?: string) => `Nicht erlaubt (${by}): ${what}${reason ? ` — ${reason}` : ''}`,
    deniedBy: {
      rule: 'Regel in den Einstellungen',
      classifier: 'Prüfmodell des Auto-Modus',
      mode: 'Berechtigungsmodus',
      hook: 'Hook',
      obeya: 'Obeya: Warten im Vordergrund',
      workspace: 'Obeya: außerhalb des Workspace',
      other: 'ohne Angabe',
    },
    /** A tool call the owner is to confirm (the repository's settings ask, or the agent's harness leaves it to them), as the question the card waits on; `reason` says which. */
    permission: (what: string, reason?: string) => `Der Agent möchte das tun und braucht dafür deine Bestätigung:\n\n${what}${reason ? `\n\nGrund der Rückfrage: ${reason}` : ''}`,
    /** Why it is asked: the repository's settings ask before commands that start so. */
    askedBefore: (prefix: string) => `Die Einstellungen des Repositorys verlangen eine Rückfrage vor \`${prefix}\`.`,
    /** Why it is asked: the harness's own review (`harness`: Antigravity) does not allow the call by itself. */
    harnessAsks: (harness: string) => `${harness} lässt das nicht von selbst zu und überlässt es dir.`,
    allow: 'Erlauben',
    /** The safeguards of the agent's model stopped it, as the question the card waits on; `to`: the model its harness offers instead, where it does. */
    flagged: (from: string, to?: string) =>
      `Die Sicherheitsprüfung von ${from} hat die Arbeit des Agenten gestoppt. Das passiert auch bei harmlosen Aufgaben.\n\n${
        to
          ? `Mit ${to} kann der Agent da weitermachen, wo er stehen geblieben ist. Wenn du stattdessen etwas schreibst, versucht er es damit noch einmal auf ${from}.`
          : `Ein anderes Modell bietet Claude Code dafür nicht an. Schreib, was der Agent anders machen soll, dann versucht er es noch einmal.`
      }`,
    switchModel: (to: string) => `Zu ${to} wechseln`,
    /** As its settings have it, Claude Code went on with another model by itself. */
    switched: (from: string, to: string) => `Die Sicherheitsprüfung von ${from} hat die Arbeit des Agenten gestoppt. Er macht mit ${to} weiter, wie es Claude Code eingestellt ist.`,
    deny: 'Ablehnen',
    limitStatus: 'Nutzungslimit',
    limitStatusUntil: (when: string) => `Nutzungslimit · weiter ${when}`,
    /** The agent started, or started afresh before it did anything, on its group's fallback: its harness is at its limit. */
    movedLimit: (from: string, when: string, to: string) => `${from} hat sein Nutzungslimit erreicht (bis ${when}): Der Agent dieser Karte läuft stattdessen auf ${to}.`,
    /** An OpenCode agent's conversation nears the context its local server gives the model, beyond which the server cuts its start off. */
    contextFull: (used: string, size: string, model: string) =>
      `Das Gespräch des Agenten braucht etwa ${used} Tokens Kontext, der lokale Server gibt ${model} ${size}. Darüber schneidet der Server den Anfang des Gesprächs ab, Obeyas Anweisungen eingeschlossen, ohne Fehlermeldung: Der Agent arbeitet dann ohne sie weiter. Mehr Kontext gibt die Kontextlänge in den Einstellungen des Servers (bei Ollama: „Context length“), ab dem nächsten Laden des Modells.`,
    movedOutage: (from: string, when: string, to: string) => `${from} ist gerade nicht erreichbar (neuer Versuch ${when}): Der Agent dieser Karte läuft stattdessen auf ${to}.`,
    /** The owner clicked "Continue with …": an agent on the other harness takes over. */
    movedByOwner: (from: string, to: string) => `Statt auf ${from} zu warten, macht ein Agent auf ${to} weiter. Er bekommt die Unterhaltung dieser Karte und das Protokoll des Agenten vor ihm.`,
    outageStatus: 'Claude nicht erreichbar',
    outageStatusUntil: (when: string) => `Claude nicht erreichbar · neuer Versuch ${when}`,
    proposesBuild: (reason: string) => `Schlägt vor, die Idee auf diesem Prototyp zu bauen: ${reason}`,
    proposedIdea: (title: string, canvas?: string) => `Idee vorgeschlagen${canvas ? ` auf der Leinwand „${canvas}“` : ''}: ${title}`,
    proposedCard: (title: string, canvas?: string) => `Aufgabe vorgeschlagen${canvas ? ` auf der Leinwand „${canvas}“` : ''}: ${title}`,
    /** What the agent proposed as `title` is there already, on `card`: added to it (`adds`: with something it did not say), done there, or dismissed by the owner. */
    foundThere: (title: string, card: string, how: 'adds' | 'same' | 'covered' | 'dismissed', why: string) =>
      `Keine neue Karte für „${title}“: ${how === 'dismissed' ? `Du hast „${card}“ verworfen.` : how === 'covered' ? `Die Arbeit von „${card}“ deckt das ab.` : `„${card}“ gibt es schon${how === 'adds' ? ' und bekommt den Nachtrag' : ''}.`}${why ? ` ${why}` : ''}`,
    /** The agent objects: what Obeya held for the same as `card` is something else, and gets its card. */
    notTheSame: (title: string, card: string, why: string, takenBack: boolean) => `„${title}“ ist doch etwas anderes als „${card}“: ${why}${takenBack ? ' Der Nachtrag dort ist zurückgenommen.' : ''}`,
    /** On a card whose agent is at work: another card's agent reported the same. */
    alsoReported: (by: string, text?: string) => `Auch gemeldet von „${by}“.${text ? ` Nachtrag: ${text}` : ''}`,
    /** An agent outside Obeya that proposed a card through the inbox: which, and in which folder (`Outside`). */
    outsideOrigin: (o: { from?: string; folder?: string }) => `${o.from?.trim() || 'Ein Agent'}${o.folder ? ` in ${o.folder}` : ''}`,
    reportTakenBack: (by: string) => `Die Meldung von „${by}“ gehört doch nicht zu dieser Karte.`,
    /** The agent's own earlier proposal, withdrawn or replaced (`by`: the proposal that takes its place). */
    withdrewProposal: (title: string, why?: string, by?: string) =>
      by ? `Ersetzt den Vorschlag „${title}“ durch „${by}“${why ? `: ${why}` : '.'}` : `Zieht den Vorschlag „${title}“ zurück${why ? `: ${why}` : '.'}`,
    /** On the accepted proposal it withdrew or replaced: who did and why. */
    superseded: (by?: string, why?: string) =>
      by ? `Der vorschlagende Agent hat diese Karte ersetzt durch „${by}“${why ? `: ${why}` : '.'}` : `Der vorschlagende Agent hat diese Karte zurückgezogen${why ? `: ${why}` : '.'}`,
    prOpened: (pr: string) => `Pull Request ${pr} geöffnet.`,
    /** The agent put a new demo on the card after a round on its pull request, and the page the pull request links still shows the one before. */
    roundDemoNotShared: 'Neue Demo nach der Runde am Pull Request: Die Seite, die er verlinkt, zeigt noch die frühere, bis du diese teilst.',
    prOpenedAfterMain: (pr: string) => `Pull Request ${pr} geöffnet. Die Arbeit bleibt auf main; die Karte ist live, sobald er gemergt ist.`,
    landing: 'Landet auf main',
    waitsForRestart: 'Wartet auf den Neustart von Obeya mit der neuen Version',
    needsClone: 'Braucht für die Antwort einen vollen Klon',
    waitsForWorkspace: 'Wartet auf Workspace',
    waitsForClone: 'Die Nachfrage wartet auf den nächsten freien Klon und geht dann von selbst weiter.',
    cloneFree: 'Ein Klon ist frei: Der Agent antwortet dort weiter.',
    /** A card waiting for the owner or in its pull request had no workspace any more when something came for its agent. */
    workspaceRegained: (path: string) => `Die Karte hatte keinen Workspace mehr: Ihr Agent arbeitet in einem neuen auf ihrem Branch weiter, ${path}.`,
    awaitsClone: 'Die Karte hat keinen Workspace mehr, und kein Klon ist frei: Ihr Agent nimmt den nächsten freien und geht dann von selbst weiter.',
    preparingWorkspace: 'Bereitet den Workspace vor …',
    workspaceFailed: (detail: string) => `Der Workspace ließ sich nicht vorbereiten: ${detail}`,
  },
  /** „Review PR #5“ to Obeya: a review card for someone outside's pull request. */
  review: {
    failed: (pr: string, why: string) => `Keine Review-Karte für PR ${/^\d+$/.test(pr) ? `#${pr}` : pr}: ${why}`,
    opened: (n: number) => `PR #${n} hat schon eine Karte: Hier ist sie.`,
    started: (n: number, author: string) => `Ein Agent prüft PR #${n} von ${author}.`,
    notOpen: (merged: boolean): string => (merged ? 'Er ist schon gemergt.' : 'Er ist geschlossen.'),
    otherRepo: (repo: string) => `Er gehört nicht zum Repository ${repo}.`,
  },
  pr: {
    comments: (n: number, author: string) =>
      n === 1 ? `Neuer Review-Kommentar von ${author}, an den Agenten weitergegeben.` : `${n} neue Review-Kommentare, an den Agenten weitergegeben.`,
    checkFailed: (names: string) => `Check fehlgeschlagen: ${names}. Der Agent sieht nach.`,
    conflict: 'Konflikt mit dem Zielbranch. Der Agent bringt den Branch auf Stand.',
    contributorPushed: (author: string) => `${author} hat neu gepusht, an den Agenten weitergegeben.`,
    stale: 'Neuer Stand seit dem letzten Review, um ein neues hat niemand gebeten. Der Agent fragt danach.',
    held: (by: string, score: string) => `Bereit zum Mergen, aber ${by} gibt nur ${score}: Unter 4/5 mergt Obeya nicht selbst. Du entscheidest.`,
    ready: 'Bereit zum Mergen: Checks grün, alle Anmerkungen erledigt, das Review ist durch. Obeya mergt.',
    readyManual: 'Bereit zum Mergen: Checks grün, alle Anmerkungen erledigt, das Review ist durch. In diesem Repository mergt Obeya nicht selbst: bitte selbst mergen.',
    mergeFailed: (reason: string) => `Obeya konnte nicht mergen: ${reason}`,
    unreadable: (reason: string) => `Obeya kann den Pull Request nicht lesen: ${reason}`,
    behind: 'Der Branch ist hinter dem Zielbranch, und das Repository mergt nur einen aktuellen. Der Agent bringt ihn auf Stand.',
    closedOnBase: (pr: string) => `Pull Request ${pr} wurde ohne Merge geschlossen, seine Änderungen sind aber schon im Zielbranch: Er gilt als gemergt.`,
    mergedOne: (pr: string, left: (string | null)[]) =>
      `Pull Request ${pr} gemergt. Live, sobald auch ${left.map((l) => (l ? `Pull Request ${l}` : 'der Pull Request dieses Repositorys')).join(' und ')} gemergt ist.`,
    intoMain: (into: string, commit: string) => `Neuer Stand des Pull Requests in ${into} gemergt (${commit}).`,
    portRecorded: (into: string) => `Der Pull Request trägt die Arbeit, die schon auf ${into} ist: Was später dazukommt, mergt Obeya in ${into}.`,
    intoMainConflict: (into: string) => `Der neue Stand des Pull Requests lässt sich nicht konfliktfrei in ${into} mergen. Der Agent löst das.`,
    intoMainBlocked: (into: string, why: string) => `Obeya kann den neuen Stand des Pull Requests nicht in ${into} mergen: ${why}`,
    mergedUpstream: (name: string) => `${name} hat den Pull Request gemergt. Live.`,
    mergedByMaintainers: (pr: string) => `PR ${pr} ist gemergt. Live.`,
  },
  idea: {
    buildAfterReply: 'So bauen, sobald die Antwort da ist; fragt der Agent noch etwas, wird nicht gebaut.',
    buildAnswer: 'So bauen, wie der Stand der Idee sagt.',
    buildLog: 'So bauen: Der Stand der Idee ist der Auftrag.',
    unbuild: 'Doch nicht bauen.',
    notBuiltNoReply: 'Nicht gebaut: Die Antwort kam nicht zustande.',
    notBuiltQuestions: 'Nicht gebaut: Der Agent hat noch Fragen.',
    notBuiltQuestion: 'Nicht gebaut: Der Agent hat noch eine Frage.',
    buildOnAnswer: (prototype: string) => `So bauen, auf Prototyp „${prototype}“.`,
    buildOnLog: (prototype: string) => `So bauen, auf dem Prototyp „${prototype}“: Sein Branch ist jetzt der dieser Aufgabe.`,
    whichPrototype: 'Auf welchem Prototyp baut das Projekt auf?',
    onPrototype: (workstream: string, prototype: string) => `${workstream} baut auf dem Prototyp „${prototype}“ auf; die anderen Prototypen sind verworfen.`,
    onNoPrototype: (unclear: boolean) => `Auf keinem: Das Plan-Doc ${unclear ? 'sagt nicht eindeutig, auf welchem' : 'baut auf keinem auf'}, also sind die Prototypen verworfen.`,
    workstreamOnLog: (prototype: string) => `Das Plan-Doc baut diesen Workstream auf dem Prototyp „${prototype}“ auf: Sein Branch ist jetzt der dieses Workstreams.`,
    splitOffAnswer: (task: string) => `Teilaufgabe abtrennen: „${task}“.`,
    splitOffLog: (task: string) => `Teilaufgabe abgetrennt: „${task}“ ist jetzt eine eigene Aufgabe; das Offene bleibt hier.`,
    /** The task "Teilaufgabe abtrennen" makes: where it comes from, after the part its agent marked. */
    settledTask: (idea: string) => `Aus der Idee „${idea}“ der Teil, der feststeht. Was dort noch offen ist, bespricht die Idee weiter; es gehört nicht zu dieser Aufgabe.`,
    settledFrom: (idea: string) => `Von der Idee „${idea}“ abgetrennt.`,
    howOn: (idea: string) => `Idee „${idea}“: wie weiter?`,
    howOnTask: (task: string) => `Aufgabe „${task}“: wie weiter?`,
    planDocAnswer: 'Als Projekt: erst ein Plan-Doc mit Workstreams.',
    planDocLog: 'Als Projekt: Ein Agent schreibt das Plan-Doc; ist es gelandet, tritt das Projekt an die Stelle der Idee.',
    planDocTaskLog: 'Als Projekt: Ein Agent schreibt das Plan-Doc; ist es gelandet, tritt das Projekt an die Stelle der Aufgabe.',
    dropped: 'Verworfen.',
    parked: 'Geparkt.',
    /** `file`: the doc to write, where the plan directory is a folder outside the repository. */
    planDocTask: (dir: string, task = false, file?: string) =>
      `Schreibe aus ${task ? 'dieser Aufgabe' : 'dem Stand dieser Idee'} ein Plan-Doc ${file ? `als \`${file}\`, in einem Ordner dieses Rechners außerhalb des Repositorys,` : `in \`${dir}/\`,`} nach den Konventionen des Repositorys (vorhandene Plan-Docs als Vorbild). Es braucht ein \`## Ziel\` (oder \`## Goal\`) und eine Checkliste unter \`## Workstreams\` (\`- [ ] **W1:** Titel. Details\`), in Pakete geschnitten, die einzeln landen können; dann zeigt Obeya es als Projekt, das an die Stelle dieser ${task ? 'Aufgabe' : 'Idee'} tritt. Baue nichts davon; nur das Plan-Doc${file ? '' : ' (und ein Verweis darauf, wo das Repository Plan-Docs verlinkt)'}.`,
    planDocIdea: (title: string) => `Idee: „${title}“`,
    planDocCard: (title: string) => `Aufgabe: „${title}“`,
    planDocPrototypes: (names: string[]) =>
      `Zu dieser Idee gibt es schon ${names.length > 1 ? `${names.length} Prototypen` : 'einen Prototyp'} (${names.map((n) => `„${n}“`).join(', ')}). Steht das Projekt, bekommt der Workstream, der auf dem gewählten Prototyp aufbaut, dessen Branch und baut darauf, sobald er startet; die anderen Prototypen verwirft Obeya dann. Plane sie also nicht noch einmal als Workstreams, sondern nimm, was sie gezeigt haben, ins Plan-Doc auf. Der Workstream, der auf dem gewählten Prototyp aufbaut, nennt ihn mit seinem Namen in Anführungszeichen; kein anderer Workstream nennt oder erwähnt einen Prototyp, und baut der Plan auf keinem auf, erwähnt keiner einen. Daran erkennt Obeya, welcher Workstream den Branch bekommt. Ist nicht klar, auf welchem Prototyp der Plan aufbaut, frag den Owner. Sag in deiner Übergabe, welcher Workstream auf welchem Prototyp aufbaut und dass die anderen verworfen werden.`,
    planDocHandedOver: (title: string, summary: string) => `„${title}“, so übergeben:\n\n${summary}`,
    planDocInProgress: (title: string) => `„${title}“: noch in Arbeit.`,
    onlyThisVariant: (others: string) => `Nur diese Variante: ${others} bauen eigene Prototypen.`,
    showAsItStands: 'Zeige die Idee so, wie der Stand der Idee sie beschreibt.',
    prototypeTitle: (idea: string) => `Prototyp: ${idea}`,
    prototypesStarted: (titles: string) => `Prototypen gestartet: ${titles}.`,
    prototypeStarted: (title: string, what: string) => `Prototyp „${title}“ gestartet${what ? `: ${what}` : ''}.`,
    prototypeReady: (title: string, demo: boolean) => `Prototyp „${title}“ fertig${demo ? '; seine Demo liegt hier' : ''}.`,
    reopened: 'Idee wieder aufgenommen.',
    briefUpdated: 'Aktualisiert den Stand der Idee',
    plansPrototypes: (approaches: string) => `Plant Prototypen: ${approaches}`,
    plansNoPrototypes: 'Plant keine Prototypen mehr',
    plansSplit: (task: string) => `Markiert eine Teilaufgabe zum Abtrennen: „${task}“`,
    plansNoSplit: 'Markiert keine Teilaufgabe zum Abtrennen mehr',
    plansRepo: (path: string) => `Wählt ein neues Repository zum Bauen: ${path}`,
    plansNoRepo: 'Wählt kein neues Repository mehr',
    decision: (question: string, answer: string) => `Entscheidung: ${question} → ${answer}`,
    becameProject: 'Das Projekt steht jetzt an der Stelle der Idee; die Idee liegt im Archiv.',
    taskBecameProject: 'Das Projekt steht jetzt an der Stelle der Aufgabe; die Aufgabe liegt im Archiv.',
    /** A workstream whose part landed while its plan doc keeps it open. */
    partLanded: 'Teil gelandet, im Plan-Doc weiter offen.',
    /** A workstream card that left its project: the doc no longer lists it, or its log belongs to another workstream. */
    leftGone: (project: string) => `Hat das Projekt „${project}“ verlassen: Das Plan-Doc führt diesen Workstream nicht mehr.`,
    leftOther: (project: string) => `Hat das Projekt „${project}“ verlassen: Dieser Verlauf gehört zu einem Workstream, den das Plan-Doc nicht mehr führt.`,
  },
  /** A card built or started in a repository Obeya creates for it. */
  newRepo: {
    held: (path: string) => `Legt das Repository ${path} an …`,
    stayed: 'Neues Repository zurückgenommen: Die Karte bleibt, wie sie war.',
    failed: (why: string) => `Repository nicht angelegt, die Karte bleibt, wie sie war: ${why}`,
    noPath: 'Für das neue Repository fehlt der Ordner.',
    taken: (path: string, canvas: string) => `Das Repository ${path} gibt es auf der Leinwand „${canvas}“ schon; wähl es dort.`,
    inside: (path: string, repo: string) => `${path} liegt im Repository ${repo}.`,
    notFolder: (path: string) => `${path} ist kein Ordner.`,
    notEmpty: (path: string) => `${path} ist nicht leer; ein Klon braucht einen neuen oder leeren Ordner.`,
    shelved: 'Die Karte ist inzwischen zurückgestellt, verworfen oder gelöscht.',
    badFrom: (from: string) => `${from} ist kein Projekt zum Klonen: owner/name auf GitHub, eine Git-URL oder ein Ordner (absolut oder ab ~).`,
    fromCommandLine: 'Die Leinwände kommen von der Kommandozeile; eine neue legt nur die Konfiguration an.',
    notStarted: (why: string) => `Die neue Leinwand startet nicht: ${why}`,
    /** In the card's conversation, once it is on the new canvas. */
    movedHere: (from: string, path: string, made: boolean) => `Von der Leinwand „${from}“ hierher umgezogen. Das Repository ${path} ${made ? 'ist neu angelegt' : 'gab es schon'}.`,
    joined: (path: string, made: boolean) => `Das Repository ${path} ${made ? 'ist neu angelegt und ' : ''}gehört jetzt zu dieser Leinwand; die Karte arbeitet darin.`,
    /** After `movedHere` or `joined`, for a repository cloned from an existing project; `fork`: the fork Obeya made of it on GitHub. */
    cloned: (path: string, from: string, fork?: string) =>
      fork
        ? `${path} ist ein Klon von ${fork}, einem Fork von ${from}, den Obeya dafür auf GitHub angelegt hat. Arbeit landet auf seinem Hauptbranch; jede Karte kann zusätzlich als Pull Request an ${from} gehen.`
        : `${path} ist ein Klon von ${from}.`,
    /** In Obeya's sheet of the canvas the card left. */
    movedAway: (title: string, canvas: string) => `„${title}“ ist auf die Leinwand „${canvas}“ umgezogen und wird dort gebaut.`,
    /** The answer the decision log records when an idea is built in a new repository. */
    buildAnswer: (path: string) => `So bauen, im neuen Repository ${path}.`,
  },
  proposal: {
    /** `how`: the button clicked, "Übernehmen und starten", "Übernehmen und besprechen" (a proposed idea) or "Als Idee besprechen". */
    acceptAfterRevision: (how: 'start' | 'discuss' | 'asIdea') =>
      `${{ start: deLabels.accept, discuss: deLabels.acceptIdea, asIdea: deLabels.acceptAsIdea }[how]}, sobald der Vorschlag überarbeitet ist; hat er noch Fragen, bleibt er Vorschlag.`,
    notAccepting: 'Doch nicht übernehmen.',
    notAcceptedNoRevision: 'Nicht übernommen: Die Überarbeitung kam nicht zustande.',
    notAcceptedQuestions: 'Nicht übernommen: Der Vorschlag hat noch Fragen.',
    notAcceptedQuestion: 'Nicht übernommen: Der Vorschlag hat noch eine Frage.',
  },
  coordinator: {
    allStarted: (names: string) => `Alle Workstreams gestartet: ${names}. Obeya legt die Reihenfolge fest.`,
    startedDespite: 'Trotzdem gestartet, ohne zu warten.',
    startTakenBack: (names: string) => `Start zurückgenommen: ${names}.`,
    dequeued: 'Aus der Warteschlange genommen.',
    movedBefore: (title: string) => `In der Warteschlange vor „${title}“ gezogen.`,
    movedAfter: (title: string) => `In der Warteschlange hinter „${title}“ gestellt.`,
    proposes: (rule: string) => `Schlägt vor: „${rule}“`,
    nothingRuns: 'Nichts läuft gerade; es geht sofort los.',
    repoDown: (repo: string) => `Nicht gestartet: Das Repository ${repo} läuft gerade nicht auf dieser Leinwand. Starte die Aufgabe wieder, sobald es zurück ist.`,
    estimateFailed: (why: string) => `Obeya konnte den Umfang nicht schätzen (${why}); die Aufgabe startet trotzdem.`,
    noConflict: 'Kein Merge-Konflikt mit laufender Arbeit zu erwarten.',
    waitsAhead: (title: string) => `„${title}“ (wartet selbst und ist vorher dran)`,
    likelyConflict: 'Wahrscheinlich Merge-Konflikte mit laufender Arbeit.',
    buildsOn: 'Baut darauf auf; startet, sobald es gelandet ist.',
    followsReview: (n: number) => `Folgeaufgabe aus dem Review von PR #${n}; startet, sobald der PR gemergt ist.`,
    reviewClosed: (review: string) => `Zurück auf geplant: Der PR von ${review} wurde ohne Merge geschlossen. Starte die Folgeaufgabe selbst, wenn sie trotzdem gebraucht wird.`,
    notStarted: (name: string) => `${name} (noch nicht gestartet)`,
    waitsFor: (names: string, reason: string) => `Obeya: wartet auf ${names}. ${reason}`,
    /** Why a card waits that only the owner's arrows hold. */
    drawn: 'Du hast die Karten verbunden; sie startet, sobald das erledigt ist.',
    /** After `waitsFor`, the cards the owner's arrows hold it for besides. */
    drawnToo: (names: string) => `Außerdem wartet sie auf ${names}: Du hast die Karten verbunden.`,
    togetherFailed: (why: string) => `Obeya konnte die Workstreams nicht gemeinsam einplanen (${why}) und prüft sie einzeln.`,
    arrangeFailed: (why: string) => `Obeya konnte nicht lesen, welcher Workstream auf welchem aufbaut (${why}); die Karten bleiben, wo sie stehen.`,
    togetherStarts: 'Gemeinsam mit den anderen Workstreams eingeplant; startet jetzt.',
    planned: (started: number, of: number) => `Eingeplant: ${started} von ${of} Workstreams starten jetzt, die anderen warten.`,
    says: (why: string) => `Obeya: ${why}`,
    workspaceFree: 'Ein Workspace ist frei; es geht los.',
    /** A card whose workspace the owner gave to another waits in the queue for the next one. */
    requeued: 'Wartet auf den nächsten freien Workspace und macht dann auf ihrem Branch weiter.',
    slotFree: 'Ein Rechner hat wieder einen Slot frei; es geht los.',
    canvasPaused: 'Die Agenten dieser Leinwand sind pausiert: Die Aufgabe startet, sobald du sie fortsetzt.',
    canvasPlays: 'Die Agenten dieser Leinwand laufen wieder; es geht los.',
    waitedDone: 'Worauf sie gewartet hat, ist erledigt; es geht los.',
    waitedDoneRecheck: 'Obeya: Worauf sie gewartet hat, ist erledigt; prüft neu gegen die laufende Arbeit.',
    waitedDoneTogether: 'Obeya: Worauf sie gewartet hat, ist erledigt; prüft sie zusammen mit den anderen Aufgaben, die jetzt frei sind.',
    freedStarts: 'Zusammen mit den anderen frei gewordenen Aufgaben geprüft; startet jetzt.',
    freedFailed: (why: string) => `Obeya konnte die frei gewordenen Aufgaben nicht gemeinsam prüfen (${why}) und prüft sie einzeln.`,
    noWorkspace: 'Kein Workspace frei: Alle sind belegt oder es ist keiner eingerichtet. Die Aufgabe startet, sobald einer frei wird.',
    dirtyWorkspaces: 'Kein Workspace frei: Jeder freie hat noch nicht committete Änderungen. Die Aufgabe startet, sobald einer sauber ist.',
    /** Where the owner chose the machine for the card. */
    noWorkspaceOn: (machine: string, why: 'none' | 'dirty' | 'slots') =>
      `${{ none: `Auf ${machine} ist kein Workspace frei, oder der Rechner ist nicht erreichbar.`, dirty: `Auf ${machine} ist kein Workspace frei: Jeder freie hat noch nicht committete Änderungen.`, slots: `Auf ${machine} ist kein Slot frei.` }[why]} Du hast diesen Rechner gewählt: Die Aufgabe startet, sobald dort Platz ist.`,
    noSlot: 'Kein Slot frei: Auf jedem Rechner mit freiem Workspace arbeiten so viele Agenten, wie er Slots hat. Die Aufgabe startet, sobald einer fertig ist.',
    ruleTaken: (rule: string) => `Regel aufgenommen: „${rule}“`,
    revised: 'Vorschlag überarbeitet.',
    reviseFailed: (why: string) => `Überarbeiten ging nicht: ${why}`,
    noRevisedText: 'der Agent hat keinen neuen Text geliefert',
  },
  claudeMd: {
    title: 'CLAUDE.md ergänzen',
    task: 'Der Owner hat diese Regeln für dieses Repo festgelegt. Arbeite sie in die CLAUDE.md ein, passend zu dem, was dort steht (Abschnitt, Ton, Länge) und ohne Dopplungen; steht eine schon sinngemäß drin, schärfe nur die Stelle. Sonst nichts ändern. Statt einer Demo genügt in der Zusammenfassung der neue Wortlaut.',
  },
  retro: {
    friction: (notes: string) => `Arbeitsrückschau, Reibung notiert:\n${notes}`,
    note: (what: string, cost: string, fix: string, setting?: string) => `– ${what} Kosten: ${cost} Verhindert hätte es: ${fix}${setting ? ` (Einstellung „${setting}“)` : ''}`,
    nothingToRead: (repo: string) => `Arbeitsrückschau für ${repo}: Seit der letzten gibt es keine Reibung zu lesen.`,
    occasion: (why: string) => `Anlass (Arbeitsrückschau): ${why}`,
    from: (repo: string, why: string, cards: string) => `Aus der Arbeitsrückschau für ${repo}. ${why} Karten: ${cards}.`,
    done: (repo: string, made: number) =>
      `Arbeitsrückschau für ${repo}: ${made ? `${made === 1 ? 'ein Vorschlag' : `${made} Vorschläge`}, auf der Leinwand und bei Obeya.` : 'nichts, was sich auf mehreren Karten wiederholt.'}`,
    onMachine: (setting: string, repo: string) => `„${setting}“ für ${repo} gilt jetzt auf diesem Rechner.`,
    committed: (setting: string, repo: string, branch: string) => `„${setting}“ für ${repo} steht jetzt in .obeya/settings.json auf ${branch} und gilt für alle.`,
    opened: (setting: string, repo: string, pr: string) => `„${setting}“ für ${repo}: Pull Request geöffnet, ${pr}. Bis er gemergt ist, gilt der Wert auf diesem Rechner.`,
  },
  share: {
    share: `${deLabels.share}: Die Seite geht online.`,
    again: `${deLabels.reshare}: Die Seite wird mit dem neuen Stand erzeugt.`,
    newDemo: `${deLabels.replace}: Die Seite zeigt jetzt diese Demo statt der geteilten.`,
    added: `${deLabels.add}: Die Seite bekommt diese Demo als Ergänzung dazu.`,
    unshare: `${deLabels.unshare}: Die Seite wird zurückgezogen.`,
    unshareOne: `${deLabels.unshare}: Die Seite geht ohne diese Demo wieder online.`,
    againWithOthers: `${deLabels.reshare}, mit anderen geteilten Demos: Die Seite wird mit dem neuen Stand erzeugt.`,
    approved: (how: 'share' | 'replace' | 'add'): string =>
      how === 'share'
        ? 'Mit der Freigabe geteilt: Die Seite geht online.'
        : how === 'add'
          ? 'Mit der Freigabe zur Seite dazugenommen: Die Seite bekommt die neueste Demo als Ergänzung dazu.'
          : 'Mit der Freigabe auf der Seite ersetzt: Die Seite zeigt jetzt die neueste Demo statt der geteilten.',
    round: (how: 'share' | 'replace' | 'add'): string =>
      how === 'share'
        ? 'Neue Demo nach der Runde am Pull Request geteilt, wie die der Freigabe: Die Seite geht online.'
        : how === 'add'
          ? 'Neue Demo nach der Runde am Pull Request zur Seite dazugenommen, wie die der Freigabe: Die Seite bekommt sie als Ergänzung dazu.'
          : 'Neue Demo nach der Runde am Pull Request auf der Seite ersetzt, wie die der Freigabe: Die Seite zeigt jetzt sie statt der geteilten.',
    notOnApproval: 'Mit der Freigabe nicht geteilt: „Mit der Freigabe teilen“ war abgewählt.',
    notAgain: 'Nicht erneut geteilt',
    notLinked: 'Der Link zum Pull Request oder Commit ist nicht auf die Seite gekommen',
    notShared: 'Nicht geteilt',
    demoGone: 'Eine Demo, die die Seite zeigt, ist nicht mehr da; „Auf der Seite ersetzen“ bringt die neueste der Aufgabe.',
    linkLater: 'Die geteilte Seite bekommt den Link zum Pull Request oder Commit mit dem nächsten Teilen.',
    noDemo: 'Die Aufgabe hat keine Demo mehr, oder ihr Repository teilt keine.',
    privateNotAllowed: 'Das Repository ist privat und nicht mehr für die persönliche Demo-Seite freigegeben. Zurückziehen geht weiter.',
    sharedAgain: (url: string) => `Erneut geteilt: ${url}`,
    linksPr: (url: string) => `Die geteilte Seite verlinkt jetzt den Pull Request: ${url}`,
    linksCommit: (url: string) => `Die geteilte Seite verlinkt jetzt den Commit auf main: ${url}`,
    tagsSet: (dimension: string, values: string[]) => `Tags von Hand gesetzt, ${dimension}: ${values.length ? values.join(', ') : 'keine'}`,
    retagged: (url: string) => `Die geteilte Seite zeigt jetzt ihre neuen Tags: ${url}`,
    noTags: 'Die Sitzung, die Tags wählt, hat für diese Seite keine gewählt.',
    tagsChosen: (tags: string) => `Tags gewählt: ${tags}`,
    shared: (url: string) => `Geteilt: ${url}`,
    prLinked: (n: number | undefined, pr: string) => `Den Link zur Demo in die Beschreibung von Pull Request #${n} eingetragen. ${pr}`,
    prNotLinked: (n: number | undefined, why: string) => `Den Link zur Demo nicht in Pull Request #${n} eingetragen: ${why}`,
    /** A review card's PR gets the demo's link as a comment, its description being the contributor's. */
    prCommented: (n: number | undefined, url: string) => `Den Link zur Demo als Kommentar an PR #${n} geschrieben. ${url}`,
    prNotCommented: (n: number | undefined, why: string) => `Den Link zur Demo nicht an PR #${n} geschrieben: ${why}`,
    /** The comment on a review card's PR that links the demo's page. */
    prComment: (artifact: boolean, url: string) => `${artifact ? 'Demo-Seite' : 'Demo-Video'}: ${url}`,
    notWithdrawnNoShare: 'Nicht zurückgezogen: Das Repository der Aufgabe teilt keine Demos mehr.',
    withdrawn: 'Die Seite ist zurückgezogen.',
    // a site Obeya keeps (`demo.site`): why a page did not go out, or did not come down
    pageIncomplete: 'Der Seite fehlen Titel, Text oder das Verzeichnis der Demo.',
    fileMissing: (file: string, dir: string) => `${file} fehlt in ${dir}.`,
    fileTooLarge: (file: string, mib: string, max: string) => `${file} ist ${mib} MiB groß; die Site nimmt höchstens ${max} MiB pro Datei.`,
    siteLacks: (dir: string, slugs: string[]) =>
      `Nicht deployt: ${dir} fehlen ${slugs.length === 1 ? 'eine Seite' : `${slugs.length} Seiten`}, die Obeya als geteilt kennt (${slugs.join(', ')}); ein Deploy nähme ${slugs.length === 1 ? 'sie' : 'sie alle'} offline. Erst das Verzeichnis wiederherstellen.`,
    envMissing: (file: string) => `${file} fehlt auf diesem Rechner.`,
    deployFailed: (code: number) => `Der Deploy der Site ist gescheitert (Exit-Code ${code}).`,
    notWithdrawn: (why: string) => `Nicht zurückgezogen: ${why}`,
    // several machines publishing to one site: the manifest read before and after each deploy
    manifestUnreadable: (url: string, why: string) =>
      `Das Manifest der Site war nicht zu lesen (${url}: ${why}). Ohne es nähme ein Deploy womöglich Seiten offline, die andere Rechner geteilt haben.`,
    loginWall: (status: number) => `HTTP ${status}, eine Umleitung auf eine Anmeldung; die headers der Site fehlen oder stimmen nicht`,
    notManifest: 'keine Manifest-Datei',
    headerKey: (key: string, header: string) => `Der Header ${header} der Site braucht ${key}, und die env-Datei der Site hat es nicht.`,
    pulling: (pages: number, mib: string) => `Lade ${pages === 1 ? 'eine Seite' : `${pages} Seiten`} von der Site, die andere Rechner geteilt haben (${mib} MiB) …`,
    pulled: (done: number, of: number) => `${done} von ${of} Seiten geladen.`,
    downloadFailed: (file: string, why: string) => `${file} war von der Site nicht zu laden (${why}).`,
    downloadBad: (file: string) => `${file} von der Site passt nicht zu ihrem Manifest.`,
    pageKept: (file: string, here: boolean) =>
      `${file} von der Site passt nicht zu ihrem Manifest, auch ohne das, was der Host selbst einfügt. ${here ? 'Diese Seite geht in dem Stand hinaus, den dieser Rechner von ihr hat' : 'Diese Seite fehlt in diesem Deploy'}; der Rechner, der sie geteilt hat, deployt sie wieder, sobald er es bemerkt.`,
    isolated: (n: number) => `Ältere Seiten mit Artefakten abgesichert (${n}): Auch unter ihrer eigenen Adresse laufen die Artefakte jetzt nur noch in der Sandbox.`,
    cameBetween: 'Der Deploy eines anderen Rechners kam dazwischen; noch eine Runde.',
    toolAfresh: (pkg: string) => `Die zwischengespeicherte Kopie von ${pkg} war unvollständig; sie wird neu installiert und der Deploy wiederholt.`,
    lostTwice: 'Zweimal kam der Deploy eines anderen Rechners dazwischen; die Site zeigt die Änderung nicht. Bitte noch einmal.',
    notSeenYet: 'Die Site zeigt den neuen Stand noch nicht; der nächste Deploy prüft wieder.',
    withdrawnElsewhere: (machine: string) => `Die Seite wurde auf einem anderen Rechner (${machine}) zurückgezogen; der Link ist weg.`,
    restored: 'Die Seite fehlte auf der Site: Der Deploy eines anderen Rechners hatte sie offline genommen. Obeya hat sie wieder deployt.',
    notRestored: (why: string) => `Die Seite fehlt auf der Site (der Deploy eines anderen Rechners hat sie offline genommen) und ist nicht wieder deployt: ${why}`,
    exported: (zip: boolean, name: string) => `Exportiert als ${zip ? 'ZIP' : 'HTML-Datei'}: ${name}`,
    rebuilt: (language: 'de' | 'en'): string =>
      `Das Demo ist in seinem Verzeichnis neu vertont, auf ${language === 'en' ? 'Englisch' : 'Deutsch'}: Die Aufgabe zeigt es mit seinen neuen Kapiteln, und der Text seiner Seite wird beim Teilen neu geschrieben.`,
    /** The line in a pull request's description that links its demo. */
    prLine: (html: boolean): string => (html ? 'Demo-Seite' : 'Demo-Video'),
  },
  /** The first card on the canvas the setup assistant created: what to try. */
  welcome: {
    title: 'Erste Aufgabe: etwas Kleines ändern',
    body: 'Schreib in diese Karte, was ein Agent in diesem Repository tun soll, zum Beispiel: „Ergänze im README, wie man das Projekt startet.“ Dann „Agent starten“: Er arbeitet auf einem eigenen Branch, fragt nach, wenn er etwas nicht selbst entscheiden soll, und zeigt dir zum Schluss eine Demo. Du gibst sie frei oder schreibst, was noch fehlt.\n\nWeitere Aufgaben legst du mit „+ Neue Aufgabe“ an, oder du sagst sie: Leertaste halten und sprechen. „Konfiguration“ → „Einrichtung prüfen“ prüft auch später, was Obeya auf diesem Rechner braucht.',
  },
  /** The same, on a canvas whose repository is still empty: what to build comes first. */
  welcomeEmpty: {
    title: 'Erste Aufgabe: beschreiben, was entstehen soll',
    body: 'Dieses Repository ist noch leer. Schreib in diese Karte, was darin entstehen soll: wofür, für wen und was die erste Version können muss, zum Beispiel: „Eine Web-App, in der unser Verein Hallenzeiten bucht. Zuerst nur: freie Zeiten sehen und eine buchen.“ Dann „Als Idee besprechen“: Ein Agent fragt nach, was noch offen ist (Plattform, Technik, Umfang), zeigt Varianten oder einen Prototyp, und „So bauen“ lässt die erste Version bauen. Weißt du schon genau, was du willst, geht auch gleich „Agent starten“. Der Agent, der die erste Version baut, richtet das Repository mit ein: ein CLAUDE.md dazu, wie man darin arbeitet, und die Einstellungen, mit denen Obeya die App startet und vorführt.\n\nWeitere Aufgaben legst du mit „+ Neue Aufgabe“ an, oder du sagst sie: Leertaste halten und sprechen. „Konfiguration“ → „Einrichtung prüfen“ prüft auch später, was Obeya auf diesem Rechner braucht.',
  },
  adapterSetup: {
    title: (repo: string) => `Obeya für ${repo} einrichten`,
    body: 'Füll mit dem Skill `obeya:settings` die Einstellungen dieses Repositorys für alle aus (`.obeya/settings.json`, in der Konfiguration unter „Einstellungen“ als „aus dem Repository“ zu sehen): welche Prüfungen laufen, wie Arbeit landet, wie ein Agent die App betreibt (starten, nach einer Änderung, für eine Demo), wie Obeya sie stoppt, und wo die Plan-Docs liegen, die Obeya als Projekte zeigt. Hat das Repository noch ein `.obeya/adapter/`, übernimm, was darin steht, in die Einstellungen und lösch es. Was du im Repository nicht herausfindest (Login, Testdaten), frag mich.',
    reason: (repo: string) => `Obeya weiß noch nicht, wie die App von ${repo} startet, welche Prüfungen laufen und wie ein Agent sie für eine Demo betreibt.`,
  },
  /** The card that gives a repository's shared demo pages a look of its own, proposed once its first page is out and while it has no theme. */
  themeCard: {
    title: (repo: string) => `Demo-Seiten von ${repo} im Look des Projekts`,
    body: 'Schreib mit dem Skill `obeya:theme` ein `.obeya/theme.css` für die geteilten Demo-Seiten dieses Repositorys: die Farbvariablen für hell und dunkel, mit Kommentaren, was jede färbt und wo ein Logo hingehört, abgeleitet aus dem eigenen Look des Repositorys (die Farben im CSS seiner App, eine Logo-Datei), wo es einen hat. Deine Demo zeigt eine geteilte Demo-Seite und die Übersicht in den Farben des Projekts, hell und dunkel, neben Obeyas eigenem Look.',
    reason: (repo: string) => `Die geteilten Demo-Seiten von ${repo} sehen aus wie Obeyas eigene; ein .obeya/theme.css gibt ihnen die Farben und das Logo des Projekts.`,
  },
  /** The card that turns a doc in the plan directory that is not a project into one. */
  preparePlanDoc: {
    title: (file: string) => `${file.slice(file.lastIndexOf('/') + 1)} als Projekt aufbereiten`,
    body: (file: string) =>
      `Bereite \`${file}\` so auf, dass Obeya es als Projekt zeigt. Obeya liest ein Plan-Doc als Projekt, wenn unter \`## Workstreams\` (oder \`## Arbeitspakete\`) eine Checkliste steht: Jeder Punkt der obersten Ebene ist ein Workstream (\`- [ ] **W1:** Titel. Details\`), ein Paket, das einzeln landen kann, und ein abgehakter ist gelandet. Das Ziel des Projekts ist der erste Absatz unter \`## Goal\` (oder \`## Ziel\`).\n\nErgänze die Checkliste, und das Ziel, wenn es fehlt, im Stil des Docs aus dem, was es plant. Führt es seine Aufgaben schon unter einer anderen Überschrift (Tasks, Meilensteine, Phasen), wird daraus die Checkliste, statt sie zu verdoppeln. Hake ab, was schon erledigt ist; ist alles erledigt, sag es mir, denn ein Projekt mit lauter abgehakten Workstreams geht gleich ins Archiv. Der übrige Text bleibt, und gebaut wird nichts davon.`,
  },
  /** The page another device gets until it is paired (src/server/remote.ts). */
  notOwner: {
    title: 'Nicht angemeldet · Obeya',
    heading: 'Dieser Browser ist nicht bei Obeya angemeldet',
    how: 'Öffne den Link, den Obeya beim Start im Terminal ausgibt („Obeya … on http://127.0.0.1:…/login?token=…“). Er gilt, bis Obeya neu startet; danach gibt Obeya einen neuen aus, und auch, wenn du es noch einmal startest, während es läuft. In der App öffnet „Im Browser öffnen“ (in den Einstellungen) Obeya angemeldet im Browser.',
    used: 'Dieser Link gilt nicht mehr: Obeya ist seither neu gestartet, oder er war für einen einzigen Browser.',
  },
  notPaired: {
    title: 'Nicht verbunden · Obeya',
    heading: 'Dieses Gerät ist nicht mit Obeya verbunden',
    how: 'Am Rechner, auf dem Obeya läuft: oben in der Leiste das Telefon-Symbol, dann den QR-Code mit der Kamera dieses Geräts scannen. Oder den Code, der dort steht, hier eingeben:',
    code: 'Code',
    pair: 'Verbinden',
    wrong: 'Dieser Code stimmt nicht oder ist abgelaufen. „Telefon verbinden“ am Rechner zeigt einen neuen.',
  },
  /** A push to the owner's phone: what the card waits for, or how many cards a push of several stands for. */
  push: {
    demo: 'Demo bereit',
    review: 'Bereit zur Abnahme',
    answered: 'Agent hat geantwortet',
    question: 'Frage an dich',
    stuck: 'Agent kommt nicht weiter',
    landing: 'Landen fehlgeschlagen',
    proposal: 'Vorschlag eines Agenten',
    superseded: 'Vom Agenten zurückgezogen oder ersetzt',
    pr: 'PR wartet auf dich',
    idea: 'Idee · du bist dran',
    several: (n: number) => `${n} Karten warten auf dich`,
  },
};

export type Messages = typeof de;

const en: Messages = {
  when: (at: number) => {
    const d = new Date(at);
    const time = `at ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
    return d.toDateString() === new Date().toDateString() ? time : `on ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
  },
  at: (at: number) => {
    const d = new Date(at);
    const year = d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' as const };
    return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', ...year }).replace(',', '')}, ${d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
  },
  quote: (s: string) => `“${s}”`,
  labels: enLabels,
  multiple: 'multiple choice',
  decided: 'Decided',
  openQuestions: 'Open questions',
  vocabulary: 'Obeya, task, follow-up, card, workstream, idea, prototype, park, demo, approve, pull request, agent.',
  converse: {
    greeting: 'I’m listening.',
    bridge: 'One moment.',
    toAgent: 'Passed on.',
    toObeya: 'One moment, I’ll see to it.',
    toAgentWith: (n: number) => `Passed on, with ${n === 1 ? 'the screenshot' : n === 2 ? 'both screenshots' : `the ${n} screenshots`}.`,
    toObeyaWith: (n: number) => `I’ll see to it, with ${n === 1 ? 'the screenshot' : n === 2 ? 'both screenshots' : `the ${n} screenshots`}.`,
    which: 'Which card do you mean?',
    whichCanvas: (names: string[]) => (names.length ? `Which canvas do you mean? There is ${listed(names.map((n) => `“${n}”`), 'and')}.` : 'There is no other canvas.'),
    undone: 'Taken back.',
    nothingToUndo: 'There is nothing left to take back.',
    left: 'All right, I’ll leave it.',
    agreed: 'All right, doing it.',
    failed: 'That did not work, sorry.',
    again: 'That did not work just now, please say it again.',
    limit: 'The usage limits of every model that can answer are reached. I’m turning conversation mode off.',
    changed: (title: string) => `Something just changed on “${title}”, so I did nothing.`,
    ask: {
      approve: (t: string) => `Shall I really approve “${t}”?`,
      stop: (t: string) => `Shall I really stop “${t}”?`,
      delete: (t: string) => `Shall I really delete “${t}”?`,
      dismiss: (t: string) => `Shall I really dismiss the proposal “${t}”?`,
      discard: (t: string) => `Shall I really throw away the prototype “${t}”?`,
      drop: (t: string) => `Shall I really drop the idea “${t}”?`,
      merge: (t: string, of: string[]) => `Shall I really merge ${of.map((x) => `“${x}”`).join(' and ')} into “${t}”?`,
      configure: (deletes: string[]) => (deletes.length ? `Shall I really change the configuration, and delete the canvas ${deletes.map((x) => `“${x}”`).join(' and ')}?` : 'Shall I really change the configuration?'),
      errand: (t: string) => `Shall I do this now: ${t}?`,
      waitFor: (t: string, then: string) => `Shall I really wait for “${t}” and then do this: ${then}?`,
      other: 'Shall I really do that?',
    },
    approving: (t: string) => `Approving “${t}”.`,
    done: { approve: (t: string) => `“${t}” is approved.`, stop: (t: string) => `“${t}” is stopped.`, delete: (t: string) => `“${t}” is deleted.` },
    refused: {
      approve: (t: string) => `“${t}” is not waiting for your approval right now.`,
      stop: (t: string) => `Nobody is working on “${t}” right now.`,
      delete: (t: string) => `I can’t delete “${t}”, it has been worked on already.`,
    },
  },
  voice: {
    notUnderstood: 'I did not understand that.',
    nothingHeard: 'I heard nothing.',
    couldNotRead: (why: string) => `I could not read that. ${why}`,
    cloudFailed: (service: string, why: string) => `${service} did not transcribe the recording (${why}).`,
    needsYes: (confirm: string) => `Not done, it needs your “yes”: ${confirm} Say it again in conversation mode, or click it on the card.`,
    outsideSkillFailed: (why: string) => `The skill for agents outside Obeya could not be installed everywhere (${why}).`,
    outsideSkillNone: 'The skill is installed nowhere: neither Claude Code nor Codex, Gemini or OpenCode is on this machine.',
    interrupted: 'Obeya restarted before I had read that. Please say it again.',
    held: (when: string) => `The usage limit is reached. I will read this by myself ${when}.`,
    heldOutage: (when: string) => `Claude cannot be reached right now, usually an outage at Anthropic (status.claude.com). I will read this by myself ${when}.`,
    undone: 'Taken back.',
    createdSpoken: 'Created by voice.',
    created: 'Created by Obeya.',
    merged: (titles: string[]) => `Merged with ${titles.map((t) => `“${t}”`).join(', ')}.`,
  },
  failure: {
    notLoggedIn: 'Claude is not logged in on this machine: run “claude” in a terminal and then “/login”.',
    codexNotLoggedIn: (host: string | null) => `Codex is no longer logged in ${host ? `on ${host}` : 'on this machine'}: “Log in to Codex” in the card’s message.`,
    geminiNotLoggedIn: (host: string | null) => `Gemini is no longer logged in ${host ? `on ${host}` : 'on this machine'}: “Reauthenticate” in the card’s message.`,
    session: (message: string) => `The agent's session failed with an error: ${message}`,
    unreachable: (message: string) => `Claude cannot be reached right now (${message}). Usually that is an outage at Anthropic, which status.claude.com shows, not a fault of your setup.`,
  },
  answer: {
    failed: (why: string) => `I could not answer the question (${why}).`,
    limited: (when: string) => `The usage limit is reached. Obeya looks this up by itself ${when}.`,
    unreachable: (when: string) => `Claude cannot be reached right now, usually an outage at Anthropic (status.claude.com). Obeya looks this up by itself ${when}.`,
    errandFailed: (why: string) => `That did not work (${why}). Whether some of it happened already, I do not know.`,
    errandLimited: (when: string) => `The usage limit is reached. Obeya does this by itself ${when}.`,
    errandUnreachable: (when: string) => `Claude cannot be reached right now, usually an outage at Anthropic (status.claude.com). Obeya does this by itself ${when}.`,
    asIdea: 'Discussed further as an idea.',
    asTask: 'Started as a task: its agent begins with this conversation.',
    walkthroughAsked: enLabels.walkthrough,
    walkthroughReply: 'I’ll tell the answer as a walkthrough.',
  },
  tool: {
    read: (file: string) => `Reads ${file}`,
    edit: (file: string) => `Edits ${file}`,
    write: (file: string) => `Writes ${file}`,
    grep: (pattern: string) => `Searches for “${pattern}”`,
    glob: (pattern: string) => `Looks for files ${pattern}`,
    webSearch: (query: string) => `Searches the web for “${query}”`,
    webFetch: (url: string) => `Fetches ${url}`,
    todo: 'Plans the next steps',
  },
  worker: {
    restarted: (earlier: string) => `Started from scratch. ${earlier}`,
    newSession: (earlier: string) => `New session. ${earlier}`,
    earlierRun: (session: string) => `The earlier run (session ${session}) is kept for the work retrospective.`,
    started: (branch: string) => `Agent started on ${branch}.`,
    reviewStarted: (n: number, author: string) => `Agent started: it reviews PR #${n} by ${author}.`,
    changesRequested: (n: number, author: string) => `Change request sent as a review comment on PR #${n}. Waiting for ${author}.`,
    pushedHeld: (n: number, commits: number, author?: string, uncommented?: boolean) =>
      `Pushed ${commits === 1 ? '1 commit' : `${commits} commits`} onto the branch of PR #${n}${author ? ` and sent the change request to ${author}. Waiting for ${author}.` : uncommented ? ', without a comment.' : ' and commented.'}`,
    pushRefused: (reason: string) => `Not pushed: ${reason}`,
    heldMoved: (head: string) => `Not pushed: the PR is at another commit than at the handover (${head}). The agent puts its commits on top and reviews what is new.`,
    postFailed: (reason: string) => `Pushed, but the text with it could not be posted: ${reason}`,
    heldEdited: (n: number) => `Edited the text for PR #${n}.`,
    heldRemoved: (n: number) => `Removed the text for PR #${n}: the commits go onto the PR without a comment.`,
    approvedMerge: (n: number) => `Approved. Obeya merges PR #${n}.`,
    mergedContribution: (n: number) => `PR #${n} merged. Live.`,
    unreviewedHead: (head: string) => `Not merged: the PR is at another commit than at the handover (${head}). The agent reviews it.`,
    mergeRefused: (reason: string) => `Not merged: ${reason}`,
    mergeConflict: (n: number) => `Not merged: PR #${n} conflicts with main. The agent resolves the conflict, then Obeya merges without a new approval.`,
    mergeConflictNoEdits: (n: number, author: string) => `Not merged: PR #${n} conflicts with main, and ${author} allows no edits by maintainers. The agent writes the conflict up as a finding for ${author}.`,
    conflictUnresolved: (n: number) => `Not merged: PR #${n} still conflicts with main, and the agent handed over no resolution.`,
    mergingResolved: (n: number) => `Conflict resolved. Obeya merges PR #${n}.`,
    mergingPr: (n: number) => `Merging PR #${n}`,
    pulledMain: (commit: string) => `Pulled main from the remote (${commit}).`,
    pullFailed: (reason: string) => `Could not pull main after the merge: ${reason}. Please pull it yourself (git pull).`,
    clashFound: (n: number, subject: string, card?: string) =>
      `Not merged: PR #${n} collides with an unpushed commit on main (“${subject}”${card ? ` of “${card}”` : ''}). Push main first, or merge anyway: then an agent resolves the conflict on main.`,
    pullStopped: (subject: string, card: string | null) =>
      `Could not pull main after the merge: it conflicts with the unpushed commit “${subject}”. Main is unchanged. ${card ? `The agent of “${card}” resolves the conflict.` : 'This card’s agent resolves the conflict.'}`,
    resolvingPull: (n: number, subject: string) => `Merging PR #${n} conflicts with the unpushed commit “${subject}” on main. The agent rebases main and resolves the conflict.`,
    resolvingStatus: (n: number) => `Resolving the conflict with PR #${n} on main`,
    resolvedPull: (n: number, commit: string) => `Conflict with PR #${n} resolved: main rebased (${commit}).`,
    pullUnresolved: (subject: string, files: string, why: string) =>
      `Could not pull main after the merge: it conflicts with the unpushed commit “${subject}” in ${files}. ${why} Please pull it yourself (git pull) and resolve the conflict.`,
    noResolver: 'No agent could take it.',
    pushedMain: (commit: string, n: number) => `Pushed main (${commit}). This card’s agent brings PR #${n} up to date with it.`,
    pushFailed: (reason: string) => `Could not push main: ${reason}`,
    resolverGaveUp: 'The agent did not resolve it.',
    contributionClosedQuestion: 'The pull request was closed without a merge. Can the card go?',
    closeCard: 'Yes, close the card',
    findingDecided: (id: number, title: string, what: string) => `Finding ${id} “${title}”: ${what}`,
    findingTo: (author: string) => `to ${author}`,
    findingSelf: 'change it myself',
    findingLater: 'as a follow-up task',
    findingDrop: 'ignore',
    findingTask: (n: number, url: string) => `From the review of PR #${n}: ${url}`,
    findingTaskMade: (n: number) => `Made a follow-up task from the review of PR #${n}.`,
    keepCard: 'No, keep it',
    laterInConversation: 'Later in the conversation:',
    approvedPr: 'Approved. The agent opens the pull request.',
    adopted: (branch: string) => `Works on the branch ${branch}.`,
    notAdopted: (branch: string, why: string) => `Not started on ${branch}: ${why}`,
    branchOpened: (branch: string) => `This card works on ${branch} already.`,
    adoptedPr: (n: number, branch: string) => `Started a task on ${branch}, the branch of PR #${n}.`,
    goOnWith: (n: number, url: string) => `Go on with PR #${n}: ${url}`,
    adoptedStarted: (branch: string, commit: string, diverged?: boolean) =>
      `Starts on ${branch} (${commit}).${diverged ? ` The local ${branch} and origin's each have commits of their own; Obeya takes the local one.` : ''}`,
    approvedPushed: (branch: string, pr: string) => `Approved and pushed to ${branch}, the branch of PR ${pr}.`,
    approvedFollows: (prs: string[]) =>
      prs.length > 1 ? `Approved. Nothing lands from the branch; the card follows PRs ${prs.join(', ')} until all are merged.` : `Approved. Nothing lands from the branch; the card follows PR ${prs[0]} until it is merged.`,
    approvedDirect: 'Approved and pushed straight to main.',
    approveAfterReply: (how: 'approve' | 'direct' | 'push') =>
      how === 'direct'
        ? 'Push it straight to main once the reply is there; if the agent still asks something, it is not pushed.'
        : how === 'push'
          ? 'Push the changes once the reply is there; if the agent still asks something, they are not pushed.'
          : 'Approve it once the reply is there; if the agent still asks something, it is not approved.',
    unapproved: (push: boolean) => (push ? 'Not pushing them after all.' : 'Not approving it after all.'),
    notApproved: (how: 'approve' | 'direct' | 'push', why: 'question' | 'noReply' | 'unhanded') =>
      `${how === 'approve' ? 'Not approved' : 'Not pushed'}: ${why === 'question' ? 'the agent still has a question.' : why === 'unhanded' ? 'the agent changed the work without handing it over again.' : 'the reply did not come.'}`,
    landedDirect: 'Pushed straight to main after the approval.',
    approvedMain: 'Approved and on main.',
    landedMain: 'Landed on main after the approval.',
    pushedLanded: (branch: string, commit: string) => `Pushed to origin/${branch} (${commit}).`,
    pushedBase: (branch: string) => `origin had no ${branch} branch yet: Obeya pushed ${branch} there, as the pull request's base.`,
    baseRefused: (branch: string, why: string) => `origin has no ${branch} branch yet, and pushing it there was refused: ${why}. The pull request needs it as its base.`,
    approvedUpstream: (into: string, name: string) => `Approved: onto ${into}, and as a pull request to ${name}.`,
    upstreamClosedQuestion: (name: string, into: string) => `${name} closed the pull request without merging it. The work is on ${into}. How should it go on?`,
    keepOnMain: (into: string) => `Keep it on ${into} only`,
    keptOnMain: (into: string) => `The pull request stays closed; the work stays on ${into}. Live.`,
    upstreamStarted: (name: string, branch: string, commit: string, mirror?: UpstreamMirror) =>
      [
        `Starts on the newest ${branch} of ${name} (${commit}).`,
        mirror?.updated ? `The local ${branch} is at that state now.` : '',
        mirror?.diverged ? `The local ${branch} has commits of its own; Obeya left it as it is.` : '',
        mirror?.checkedOut ? `The local ${branch} is checked out; Obeya left it as it is.` : '',
        mirror?.pushed ? `origin/${branch} is at that state now too.` : '',
        mirror?.pushProblem ? `origin refused the push of ${branch}: ${mirror.pushProblem}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    landedPushRefused: (branch: string, reason: string) => `Landed, but origin refused the push of ${branch}: ${reason}. ${branch} on origin stays behind; the next landing pushes again.`,
    landedPushMoved: (branch: string) => `Landed, but not pushed to origin: ${branch} there has commits this one lacks, and Obeya never forces a push. ${branch} on origin stays behind.`,
    switchedToMain: (branch: string | null, commit: string) =>
      branch ? `The Obeya checkout was on the branch ${branch}. Obeya switched it to main to land the work; ${branch} stays as it was.` : `The Obeya checkout was on no branch (${commit}). Obeya switched it to main to land the work.`,
    approvedUnchanged: 'Approved. Without a change to the code there is nothing to land: done.',
    doneUnchanged: 'Finished without a change to the code: done.',
    startedInFolder: 'Agent started in the folder.',
    approvedFolder: 'Approved. The changes stay in the folder: done.',
    undone: (n: number) => (n === 1 ? 'Changes discarded: 1 file put back.' : `Changes discarded: ${n} files put back.`),
    undoChangedSince: (files: string) => `Changed by someone else since, so left alone: ${files}.`,
    undoLost: (files: string) => `Cannot be undone, no copy from before: ${files}.`,
    undoShared: (files: string) => `Changed at the same time as another card, so left alone: ${files}.`,
    prototypeDiscarded: 'Discarded; the code is gone, demo and log stay in the archive.',
    prototypeBuiltInto: (workstream: string) => `Built: workstream ${workstream} is built on this prototype.`,
    prototypeBuilt: (idea: string) => `Built: the idea “${idea}” is built on this prototype.`,
    prototypeDiscardedOnIdea: (title: string) => `Prototype “${title}” discarded; it is in the archive with its demo.`,
    merged: 'Pull request merged. Live.',
    mergedTicked: 'Ticked off in the plan doc on the default branch: the pull request counts as merged. Live.',
    tickedFreed: 'Ticked off in the plan doc: workspace freed.',
    goneFreed: 'No longer in the plan doc on the default branch: workspace freed.',
    workspaceGone: (path: string, then: 'planned' | 'start' | 'agent') =>
      `The workspace ${path} no longer exists: freed${then === 'planned' ? ', the card is planned again' : ''}. ${then === 'agent' ? 'Its agent takes a fresh one on its branch as soon as something comes for it.' : 'The next start takes another.'}`,
    prClosed: 'Pull request closed without a merge.',
    prStillClosed: 'The pull request is still closed and not merged.',
    revoking: 'Taking back the approval …',
    revokedApproval: 'Approval taken back: the next handover waits for you again instead of landing by itself.',
    revokedPr: (prs: string[]) =>
      prs.length ? `Approval taken back: ${prs.length > 1 ? `pull requests ${prs.join(', ')}` : `pull request ${prs[0]}`} closed without a merge. The task waits for you again.` : 'Approval taken back before the pull request was open. The task waits for you again.',
    reverted: (commit: string) => `Approval taken back: reverted on main (${commit}). The work is back on the task's branch and waits for you.`,
    rollbackOpened: (n: number, of: number) => `Approval taken back: rollback PR #${n} reverts PR #${of}. Obeya merges it once it is ready; then the task waits for you again.`,
    rolledBack: (n: number) => `Rollback PR #${n} merged: the work is off main and back on the task's branch. The task waits for you.`,
    rollbackClosed: (n: number) => `Rollback PR #${n} closed without a merge: the work stays on main, and the task is live again.`,
    notReapplied: 'The work could not go back onto the branch, since main has changed since. The agent brings it back and hands over again.',
    revokeFailed: (why: string) => `Approval not taken back: ${why}`,
    revokeNoWorkspace: 'No workspace is free. Try again once one is.',
    revokeLanding: 'the work is landing right now, with the approval that still held.',
    revokeCutOff: 'Obeya stopped while doing it; main is unchanged. Please try again.',
    revokedAfterRestart: 'Approval taken back: the work is off main and back on the task’s branch. The task waits for you.',
    prClosedQuestion: 'The pull request was closed without being merged. How should it go on?',
    elsewhereClosedQuestion: 'The pull request in the other repository was closed without being merged. The work is on main. How should it go on?',
    reopen: 'Reopen it',
    discardWork: 'Discard the work',
    stopped: 'Stopped.',
    evicting: 'Giving up the workspace …',
    evicted: (path: string) =>
      `Workspace taken away: ${path} goes to a waiting task. Uncommitted work is kept in a commit on the branch; at the next start it is back, as uncommitted changes.`,
    evictFailed: (why: string) => `The workspace could not be given up (${why}); the task is stopped and keeps it.`,
    archivedFreed: (path: string) =>
      `Workspace given back: the repository runs again, and the task is archived. Its branch stays in ${path}, uncommitted work in a commit on it; at the next start it is back, as uncommitted changes.`,
    pausing: 'Pausing once the work is at a safe point.',
    pausedByOwner: 'Paused.',
    resumedByOwner: 'Resumed.',
    snoozed: (at: string, why?: string) => `Snoozed until ${at}${why ? ` · ${why}` : ''}`,
    awaits: (title: string, state: AwaitedState, at?: string) => `“${title}” ${state === 'done' ? 'is done' : 'waits for you'}${at ? `, at the latest ${at}` : ''}`,
    contributorNext: (author: string, at?: string) => `${author} responds${at ? `, at the latest ${at}` : ''}`,
    woke: (why: string) => `Woke up: ${why}`,
    wokeWhy: {
      time: 'the time has come',
      owner: 'woken by you',
      news: 'news for the agent',
      needsYou: 'the card needs you',
      card: (title: string, met: Awaited, state: AwaitedState) =>
        `“${title}” ${{ reached: state === 'done' ? 'is done' : 'waits for you', gone: 'is gone', archived: 'was archived', stopped: 'was stopped', dropped: 'was dropped' }[met]}`,
    },
    parked: 'Stopped the app in the workspace while the card waits. The agent starts it again when it needs it.',
    parkKept: 'The app in the workspace keeps running while the card waits: it holds data that should stay. To have it stopped anyway, tell the agent.',
    parkRefused: {
      changed: 'The app in the workspace keeps running while the card waits: the program that stops it is not the one you trusted here, so Obeya does not run it by itself. To have the app stopped, tell the agent.',
      open: 'The app in the workspace keeps running while the card waits: on this machine Obeya cannot keep the program that stops it from changing files outside the workspace. To have the app stopped, tell the agent.',
    },
    parkFailed: (output: string) => `Stopping the app in the workspace failed: ${output}`,
    /** The page the owner's browser gets for a card whose app no longer runs. */
    appGone: 'The app of this card no longer runs. To have the agent start it again, tell it on the card.',
    /** The page another device gets for a card's app that Obeya could not make reachable for it. */
    appUnreachable: (why: string) => `The app of this card runs, but Obeya could not make it reachable from this device: ${why}`,
    stoppedPrOpen: (n: number) => `Stopped. Pull request #${n} stays open.`,
    restartDue: (pause: Pause) => `Obeya is about to ${pause === 'stop' ? 'stop' : pause === 'repo' ? "restart this repository's agents" : 'restart'}; the agent pauses at the next safe point.`,
    restartWaits: (pause: Pause) =>
      pause === 'stop'
        ? 'Obeya waits to stop; the agent goes on once Obeya runs again.'
        : pause === 'repo'
          ? "Obeya waits to restart this repository's agents; the agent goes on after that."
          : 'Obeya waits to restart; the agent goes on after the restart.',
    restartStillDue: (pause: Pause) => `The agent woke before Obeya's ${pause === 'stop' ? 'stop' : 'restart'}; Obeya tells it the ${pause === 'stop' ? 'stop' : 'restart'} still waits for it.`,
    limitResumes: (when: string) => `The agent goes on by itself ${when}.`,
    limitRetries: (when: string) => `Obeya tries again ${when}.`,
    outageRetries: (when: string) => `Obeya tries again ${when}, and on by itself until Claude answers.`,
    paused: (pause: Pause) => (pause === 'stop' ? 'Paused until Obeya runs again.' : pause === 'repo' ? "Paused until this repository's agents restart." : 'Paused until Obeya has restarted.'),
    hostLost: (host: string) => `The connection to ${host} is gone; the agent goes on once ${host} can be reached again.`,
    hostBack: (host: string) => `${host} can be reached again; the agent goes on.`,
    stalled: 'The agent stopped without being done.',
    unanswered: 'The agent stopped without answering your message. Write again and it goes on.',
    prNotOpened: (reason: string) => `${reason} The pull request is not open yet.`,
    remainsUndone: (reason: string) => `${reason} What was left to do after the landing is not done; “Stop” closes the card without the rest.`,
    tryAgain: 'Try again',
    sessionEnded: (reason: string) => `${reason} “Try again” resumes the agent with its conversation so far; “Stop” and then “Start again” begin a new session on the task’s branch.`,
    denied: (what: string, by: string, reason?: string) => `Not allowed (${by}): ${what}${reason ? ` — ${reason}` : ''}`,
    deniedBy: {
      rule: 'a rule in the settings',
      classifier: "auto mode's classifier",
      mode: 'the permission mode',
      hook: 'a hook',
      obeya: 'Obeya: waiting in the foreground',
      workspace: 'Obeya: outside the workspace',
      other: 'no reason given',
    },
    permission: (what: string, reason?: string) => `The agent wants to do this and needs your confirmation:\n\n${what}${reason ? `\n\nWhy it asks: ${reason}` : ''}`,
    askedBefore: (prefix: string) => `the repository’s settings ask before \`${prefix}\`.`,
    harnessAsks: (harness: string) => `${harness} does not allow this on its own and leaves it to you.`,
    allow: 'Allow',
    flagged: (from: string, to?: string) =>
      `${from}'s safeguards stopped the agent's work. This also happens with harmless tasks.\n\n${
        to
          ? `With ${to}, the agent can go on where it stopped. If you write something instead, it tries again with that on ${from}.`
          : `Claude Code offers no other model for it. Write what the agent should do differently, and it tries again.`
      }`,
    switchModel: (to: string) => `Switch to ${to}`,
    switched: (from: string, to: string) => `${from}'s safeguards stopped the agent's work. It goes on with ${to}, as Claude Code is set to.`,
    deny: 'Deny',
    limitStatus: 'Usage limit',
    limitStatusUntil: (when: string) => `Usage limit · continues ${when}`,
    movedLimit: (from: string, when: string, to: string) => `${from} has reached its usage limit (until ${when}): this card's agent runs on ${to} instead.`,
    contextFull: (used: string, size: string, model: string) =>
      `The agent's conversation needs about ${used} tokens of context, and the local server gives ${model} ${size}. Beyond that, the server cuts off the conversation's start, Obeya's instructions included, without an error: the agent then works on without them. More context comes from the context length in the server's settings (Ollama: “Context length”), from the model's next load.`,
    movedOutage: (from: string, when: string, to: string) => `${from} cannot be reached right now (tries again ${when}): this card's agent runs on ${to} instead.`,
    movedByOwner: (from: string, to: string) => `Instead of waiting for ${from}, an agent on ${to} goes on. It gets this card's conversation and the transcript of the agent before it.`,
    outageStatus: 'Claude not reachable',
    outageStatusUntil: (when: string) => `Claude not reachable · tries again ${when}`,
    proposesBuild: (reason: string) => `Proposes building the idea on this prototype: ${reason}`,
    proposedIdea: (title: string, canvas?: string) => `Proposed an idea${canvas ? ` on the canvas “${canvas}”` : ''}: ${title}`,
    proposedCard: (title: string, canvas?: string) => `Proposed a task${canvas ? ` on the canvas “${canvas}”` : ''}: ${title}`,
    foundThere: (title: string, card: string, how: 'adds' | 'same' | 'covered' | 'dismissed', why: string) =>
      `No new card for “${title}”: ${how === 'dismissed' ? `you dismissed “${card}”.` : how === 'covered' ? `the work of “${card}” covers it.` : `“${card}” is there already${how === 'adds' ? ' and gets the addendum' : ''}.`}${why ? ` ${why}` : ''}`,
    notTheSame: (title: string, card: string, why: string, takenBack: boolean) => `“${title}” is something else than “${card}” after all: ${why}${takenBack ? ' The addendum there is taken back.' : ''}`,
    alsoReported: (by: string, text?: string) => `Also reported by “${by}”.${text ? ` Addendum: ${text}` : ''}`,
    outsideOrigin: (o: { from?: string; folder?: string }) => `${o.from?.trim() || 'An agent'}${o.folder ? ` in ${o.folder}` : ''}`,
    reportTakenBack: (by: string) => `What “${by}” reported does not belong to this card after all.`,
    withdrewProposal: (title: string, why?: string, by?: string) =>
      by ? `Replaces the proposal “${title}” by “${by}”${why ? `: ${why}` : '.'}` : `Withdraws the proposal “${title}”${why ? `: ${why}` : '.'}`,
    superseded: (by?: string, why?: string) =>
      by ? `The agent that proposed this card replaced it by “${by}”${why ? `: ${why}` : '.'}` : `The agent that proposed this card withdrew it${why ? `: ${why}` : '.'}`,
    prOpened: (pr: string) => `Pull request ${pr} opened.`,
    roundDemoNotShared: 'New demo after the round on the pull request: the page it links still shows the earlier one until you share this one.',
    prOpenedAfterMain: (pr: string) => `Pull request ${pr} opened. The work stays on main; the card is live once it is merged.`,
    landing: 'Landing on main',
    waitsForRestart: 'Waits for Obeya to restart with the new version',
    needsClone: 'Needs a full clone to answer',
    waitsForWorkspace: 'Waiting for a workspace',
    waitsForClone: 'The follow-up waits for the next free clone and then goes on by itself.',
    cloneFree: 'A clone is free: the agent goes on answering there.',
    workspaceRegained: (path: string) => `The card had no workspace any more: its agent goes on in a fresh one on its branch, ${path}.`,
    awaitsClone: 'The card has no workspace any more, and no clone is free: its agent takes the next free one and then goes on by itself.',
    preparingWorkspace: 'Preparing the workspace …',
    workspaceFailed: (detail: string) => `The workspace could not be prepared: ${detail}`,
  },
  review: {
    failed: (pr: string, why: string) => `No review card for PR ${/^\d+$/.test(pr) ? `#${pr}` : pr}: ${why}`,
    opened: (n: number) => `PR #${n} has a card already: here it is.`,
    started: (n: number, author: string) => `An agent reviews PR #${n} by ${author}.`,
    notOpen: (merged: boolean) => (merged ? 'It is merged already.' : 'It is closed.'),
    otherRepo: (repo: string) => `It does not belong to the repository ${repo}.`,
  },
  pr: {
    comments: (n: number, author: string) =>
      n === 1 ? `New review comment from ${author}, passed on to the agent.` : `${n} new review comments, passed on to the agent.`,
    checkFailed: (names: string) => `Check failed: ${names}. The agent looks into it.`,
    conflict: 'Conflict with the base branch. The agent brings the branch up to date.',
    contributorPushed: (author: string) => `${author} pushed new commits, passed to the agent.`,
    stale: 'New commits since the last review, and nobody asked for another one. The agent asks for it.',
    held: (by: string, score: string) => `Ready to merge, but ${by} gives only ${score}: below 4/5 Obeya does not merge by itself. Your call.`,
    ready: 'Ready to merge: checks green, all comments resolved, the review is through. Obeya merges.',
    readyManual: 'Ready to merge: checks green, all comments resolved, the review is through. In this repository Obeya does not merge by itself: please merge it yourself.',
    mergeFailed: (reason: string) => `Obeya could not merge: ${reason}`,
    unreadable: (reason: string) => `Obeya cannot read the pull request: ${reason}`,
    behind: 'The branch is behind the base branch, and the repository merges only an up-to-date one. The agent brings it up to date.',
    closedOnBase: (pr: string) => `Pull request ${pr} was closed without a merge, but its changes are on the base branch already: it counts as merged.`,
    mergedOne: (pr: string, left: (string | null)[]) =>
      `Pull request ${pr} merged. Live once ${left.map((l) => (l ? `pull request ${l}` : 'the pull request of this repository')).join(' and ')} ${left.length > 1 ? 'are' : 'is'} merged too.`,
    intoMain: (into: string, commit: string) => `Merged the pull request's new commits into ${into} (${commit}).`,
    portRecorded: (into: string) => `The pull request carries the work that is on ${into} already: what is added to it later, Obeya merges into ${into}.`,
    intoMainConflict: (into: string) => `The pull request's new commits do not merge into ${into} without conflicts. The agent resolves it.`,
    intoMainBlocked: (into: string, why: string) => `Obeya cannot merge the pull request's new commits into ${into}: ${why}`,
    mergedUpstream: (name: string) => `${name} merged the pull request. Live.`,
    mergedByMaintainers: (pr: string) => `PR ${pr} is merged. Live.`,
  },
  idea: {
    buildAfterReply: 'Build it once the reply is there; if the agent still asks something, it is not built.',
    buildAnswer: 'Build it as the idea stands.',
    buildLog: 'Build it: where the idea stands is the task.',
    unbuild: 'Not building it after all.',
    notBuiltNoReply: 'Not built: the reply did not come.',
    notBuiltQuestions: 'Not built: the agent still has questions.',
    notBuiltQuestion: 'Not built: the agent still has a question.',
    buildOnAnswer: (prototype: string) => `Build it, on the prototype “${prototype}”.`,
    buildOnLog: (prototype: string) => `Build it, on the prototype “${prototype}”: its branch is now this task’s.`,
    whichPrototype: 'Which prototype does the project build on?',
    onPrototype: (workstream: string, prototype: string) => `${workstream} builds on the prototype “${prototype}”; the other prototypes are discarded.`,
    onNoPrototype: (unclear: boolean) => `On none: the plan doc ${unclear ? 'does not say clearly which' : 'builds on none'}, so the prototypes are discarded.`,
    workstreamOnLog: (prototype: string) => `The plan doc builds this workstream on the prototype “${prototype}”: its branch is now this workstream’s.`,
    splitOffAnswer: (task: string) => `Split off a task: “${task}”.`,
    splitOffLog: (task: string) => `Task split off: “${task}” is now a task of its own; what is open stays here.`,
    settledTask: (idea: string) => `The part of the idea “${idea}” that is settled. What is still open there, the idea goes on discussing; it is not part of this task.`,
    settledFrom: (idea: string) => `Split off from the idea “${idea}”.`,
    howOn: (idea: string) => `Idea “${idea}”: how to go on?`,
    howOnTask: (task: string) => `Task “${task}”: how to go on?`,
    planDocAnswer: 'As a project: a plan doc with workstreams first.',
    planDocLog: 'As a project: an agent writes the plan doc; once it has landed, the project takes the idea’s place.',
    planDocTaskLog: 'As a project: an agent writes the plan doc; once it has landed, the project takes the task’s place.',
    dropped: 'Dropped.',
    parked: 'Parked.',
    planDocTask: (dir: string, task = false, file?: string) =>
      `Write a plan doc ${file ? `as \`${file}\`, in a folder of this machine outside the repository,` : `in \`${dir}/\``} from ${task ? 'this task' : 'where this idea stands'}, following the repository’s conventions (existing plan docs as the model). It needs a \`## Goal\` (or \`## Ziel\`) and a checklist under \`## Workstreams\` (\`- [ ] **W1:** Title. Details\`), cut into packages that can land one by one; then Obeya shows it as a project that takes the place of this ${task ? 'task' : 'idea'}. Build none of it; only the plan doc${file ? '' : ' (and a link to it where the repository links plan docs)'}.`,
    planDocIdea: (title: string) => `Idea: “${title}”`,
    planDocCard: (title: string) => `Task: “${title}”`,
    planDocPrototypes: (names: string[]) =>
      `This idea already has ${names.length > 1 ? `${names.length} prototypes` : 'a prototype'} (${names.map((n) => `“${n}”`).join(', ')}). Once the project stands, the workstream that builds on the chosen prototype gets its branch and builds on it when it starts; Obeya then discards the other prototypes. So do not plan them again as workstreams; take what they showed into the plan doc. The workstream that builds on the chosen prototype names it by its name in quotes; no other workstream names or mentions a prototype, and where the plan builds on none, none mentions one. That is how Obeya knows which workstream gets the branch. If it is not clear which prototype the plan builds on, ask the owner. Say in your handover which workstream builds on which prototype, and that the others are discarded.`,
    planDocHandedOver: (title: string, summary: string) => `“${title}”, handed over like this:\n\n${summary}`,
    planDocInProgress: (title: string) => `“${title}”: still in progress.`,
    onlyThisVariant: (others: string) => `Only this variant: ${others} get prototypes of their own.`,
    showAsItStands: 'Show the idea as where the idea stands describes it.',
    prototypeTitle: (idea: string) => `Prototype: ${idea}`,
    prototypesStarted: (titles: string) => `Prototypes started: ${titles}.`,
    prototypeStarted: (title: string, what: string) => `Prototype “${title}” started${what ? `: ${what}` : ''}.`,
    prototypeReady: (title: string, demo: boolean) => `Prototype “${title}” is ready${demo ? '; its demo is here' : ''}.`,
    reopened: 'Idea taken up again.',
    briefUpdated: 'Updates where the idea stands',
    plansPrototypes: (approaches: string) => `Plans prototypes: ${approaches}`,
    plansNoPrototypes: 'Plans no prototypes any more',
    plansSplit: (task: string) => `Marks a task to split off: “${task}”`,
    plansNoSplit: 'Marks no task to split off any more',
    plansRepo: (path: string) => `Picks a new repository to build in: ${path}`,
    plansNoRepo: 'No longer picks a new repository',
    decision: (question: string, answer: string) => `Decision: ${question} → ${answer}`,
    becameProject: 'The project now stands in the idea’s place; the idea is in the archive.',
    taskBecameProject: 'The project now stands in the task’s place; the task is in the archive.',
    partLanded: 'Part landed; the plan doc keeps it open.',
    leftGone: (project: string) => `Left the project “${project}”: the plan doc no longer lists this workstream.`,
    leftOther: (project: string) => `Left the project “${project}”: this history belongs to a workstream the plan doc no longer lists.`,
  },
  newRepo: {
    held: (path: string) => `Creating the repository ${path} …`,
    stayed: 'New repository taken back: the card stays as it was.',
    failed: (why: string) => `Repository not created, the card stays as it was: ${why}`,
    noPath: 'The new repository has no folder yet.',
    taken: (path: string, canvas: string) => `The repository ${path} is on the canvas “${canvas}” already; choose it there.`,
    inside: (path: string, repo: string) => `${path} lies inside the repository ${repo}.`,
    notFolder: (path: string) => `${path} is not a folder.`,
    notEmpty: (path: string) => `${path} is not empty; a clone needs a new or empty folder.`,
    shelved: 'The card was parked, dropped or deleted meanwhile.',
    badFrom: (from: string) => `${from} is no project to clone: owner/name on GitHub, a git URL or a folder (absolute or from ~).`,
    fromCommandLine: 'The canvases come from the command line; a new one would only go into the configuration.',
    notStarted: (why: string) => `The new canvas does not start: ${why}`,
    movedHere: (from: string, path: string, made: boolean) => `Moved here from the canvas “${from}”. The repository ${path} ${made ? 'is new' : 'existed already'}.`,
    joined: (path: string, made: boolean) => `The repository ${path} ${made ? 'is new and ' : ''}belongs to this canvas now; the card works in it.`,
    cloned: (path: string, from: string, fork?: string) =>
      fork
        ? `${path} is a clone of ${fork}, a fork of ${from} that Obeya made for it on GitHub. Work lands on its main branch; each card may also go to ${from} as a pull request.`
        : `${path} is a clone of ${from}.`,
    movedAway: (title: string, canvas: string) => `“${title}” moved to the canvas “${canvas}” and is built there.`,
    buildAnswer: (path: string) => `Build it like this, in the new repository ${path}.`,
  },
  proposal: {
    acceptAfterRevision: (how: 'start' | 'discuss' | 'asIdea') =>
      `${{ start: enLabels.accept, discuss: enLabels.acceptIdea, asIdea: enLabels.acceptAsIdea }[how]} once the proposal is revised; if it still has questions, it stays a proposal.`,
    notAccepting: 'Not accepting it after all.',
    notAcceptedNoRevision: 'Not accepted: the revision did not come.',
    notAcceptedQuestions: 'Not accepted: the proposal still has questions.',
    notAcceptedQuestion: 'Not accepted: the proposal still has a question.',
  },
  coordinator: {
    allStarted: (names: string) => `All workstreams started: ${names}. Obeya decides their order.`,
    startedDespite: 'Started anyway, without waiting.',
    startTakenBack: (names: string) => `Start taken back: ${names}.`,
    dequeued: 'Taken out of the queue.',
    movedBefore: (title: string) => `Moved ahead of “${title}” in the queue.`,
    movedAfter: (title: string) => `Moved behind “${title}” in the queue.`,
    proposes: (rule: string) => `Proposes: “${rule}”`,
    nothingRuns: 'Nothing is running; it starts right away.',
    repoDown: (repo: string) => `Not started: the repository ${repo} does not run on this canvas right now. Start the task again once it is back.`,
    estimateFailed: (why: string) => `Obeya could not estimate the scope (${why}); the task starts anyway.`,
    noConflict: 'No merge conflict with work in progress expected.',
    waitsAhead: (title: string) => `“${title}” (waiting itself, and ahead in the queue)`,
    likelyConflict: 'Likely merge conflicts with work in progress.',
    buildsOn: 'Builds on it; starts once that has landed.',
    followsReview: (n: number) => `A follow-up task from the review of PR #${n}; starts once the PR is merged.`,
    reviewClosed: (review: string) => `Back to planned: the PR of ${review} was closed without a merge. Start the follow-up task yourself if it is still needed.`,
    notStarted: (name: string) => `${name} (not started yet)`,
    waitsFor: (names: string, reason: string) => `Obeya: waits for ${names}. ${reason}`,
    drawn: 'You connected the cards; it starts once that is done.',
    drawnToo: (names: string) => `It also waits for ${names}: you connected the cards.`,
    togetherFailed: (why: string) => `Obeya could not plan the workstreams together (${why}); it checks them one by one.`,
    arrangeFailed: (why: string) => `Obeya could not read which workstream builds on which (${why}); the cards stay where they are.`,
    togetherStarts: 'Planned together with the other workstreams; starts now.',
    planned: (started: number, of: number) => `Planned: ${started} of ${of} workstreams start now, the others wait.`,
    says: (why: string) => `Obeya: ${why}`,
    workspaceFree: 'A workspace is free; it starts.',
    requeued: 'Waits for the next free workspace and then goes on on its branch.',
    slotFree: 'A machine has a free slot again; it starts.',
    canvasPaused: "This canvas's agents are paused: the task starts once you resume them.",
    canvasPlays: "This canvas's agents run again; it starts.",
    waitedDone: 'What it waited for is done; it starts.',
    waitedDoneRecheck: 'Obeya: what it waited for is done; checks it again against the work in progress.',
    waitedDoneTogether: 'Obeya: what it waited for is done; checks it together with the other tasks free now.',
    freedStarts: 'Checked together with the other tasks freed at the same time; starts now.',
    freedFailed: (why: string) => `Obeya could not check the freed tasks together (${why}); it checks them one by one.`,
    noWorkspace: 'No workspace free: all are taken or none is set up. The task starts as soon as one is free.',
    dirtyWorkspaces: 'No workspace free: every free one has uncommitted changes. The task starts as soon as one is clean.',
    noWorkspaceOn: (machine: string, why: 'none' | 'dirty' | 'slots') =>
      `${{ none: `No workspace is free on ${machine}, or the machine cannot be reached.`, dirty: `No workspace is free on ${machine}: every free one has uncommitted changes.`, slots: `No slot is free on ${machine}.` }[why]} You chose this machine: the task starts as soon as there is room.`,
    noSlot: 'No slot free: every machine with a free workspace has as many agents at work as it has slots. The task starts as soon as one is done.',
    ruleTaken: (rule: string) => `Rule added: “${rule}”`,
    revised: 'Proposal revised.',
    reviseFailed: (why: string) => `Revising did not work: ${why}`,
    noRevisedText: 'the agent gave no new text',
  },
  claudeMd: {
    title: 'Add to CLAUDE.md',
    task: 'The owner set these rules for this repository. Work them into the CLAUDE.md, fitting what is there (section, tone, length) and without repeating anything; where one is in it already in other words, only sharpen that place. Change nothing else. Instead of a demo, the new wording in the summary is enough.',
  },
  retro: {
    friction: (notes: string) => `Work retrospective, friction noted:\n${notes}`,
    note: (what: string, cost: string, fix: string, setting?: string) => `– ${what} Cost: ${cost} What would have prevented it: ${fix}${setting ? ` (setting “${setting}”)` : ''}`,
    nothingToRead: (repo: string) => `Work retrospective for ${repo}: no friction to read since the last one.`,
    occasion: (why: string) => `Occasion (work retrospective): ${why}`,
    from: (repo: string, why: string, cards: string) => `From the work retrospective for ${repo}. ${why} Cards: ${cards}.`,
    done: (repo: string, made: number) =>
      `Work retrospective for ${repo}: ${made ? `${made === 1 ? 'one proposal' : `${made} proposals`}, on the canvas and with Obeya.` : 'nothing that recurs on several cards.'}`,
    onMachine: (setting: string, repo: string) => `“${setting}” for ${repo} now applies on this machine.`,
    committed: (setting: string, repo: string, branch: string) => `“${setting}” for ${repo} is now in .obeya/settings.json on ${branch} and applies to everyone.`,
    opened: (setting: string, repo: string, pr: string) => `“${setting}” for ${repo}: pull request opened, ${pr}. Until it is merged, the value applies on this machine.`,
  },
  share: {
    share: `${enLabels.share}: the page goes online.`,
    again: `${enLabels.reshare}: the page is made anew.`,
    newDemo: `${enLabels.replace}: the page now shows this demo instead of the shared ones.`,
    added: `${enLabels.add}: the page gets this demo as an addendum.`,
    unshare: `${enLabels.unshare}: the page is withdrawn.`,
    unshareOne: `${enLabels.unshare}: the page goes online again without this demo.`,
    againWithOthers: `${enLabels.reshare}, with other shared demos: the page is made anew.`,
    approved: (how: 'share' | 'replace' | 'add'): string =>
      how === 'share'
        ? 'Shared with the approval: the page goes online.'
        : how === 'add'
          ? 'Added to the page with the approval: the page gets the latest demo as an addendum.'
          : 'Replaced on the page with the approval: the page now shows the latest demo instead of the shared ones.',
    round: (how: 'share' | 'replace' | 'add'): string =>
      how === 'share'
        ? 'New demo after the round on the pull request shared, as the approval’s was: the page goes online.'
        : how === 'add'
          ? 'New demo after the round on the pull request added to the page, as the approval’s was: the page gets it as an addendum.'
          : 'New demo after the round on the pull request replaced on the page, as the approval’s was: the page now shows it instead of the shared ones.',
    notOnApproval: 'Not shared with the approval: “Share on approval” was unticked.',
    notAgain: 'Not shared again',
    notLinked: 'The link to the pull request or commit did not get onto the page',
    notShared: 'Not shared',
    demoGone: 'A demo the page shows is gone; “Replace on the page” brings the task’s latest.',
    linkLater: 'The shared page gets the link to the pull request or commit with the next share.',
    noDemo: 'The task has no demo any more, or its repository shares none.',
    privateNotAllowed: 'The repository is private and no longer allowed on the personal demo site. Withdrawing still works.',
    sharedAgain: (url: string) => `Shared again: ${url}`,
    linksPr: (url: string) => `The shared page now links the pull request: ${url}`,
    linksCommit: (url: string) => `The shared page now links the commit on main: ${url}`,
    tagsSet: (dimension: string, values: string[]) => `Tags set by hand, ${dimension}: ${values.length ? values.join(', ') : 'none'}`,
    retagged: (url: string) => `The shared page now shows its new tags: ${url}`,
    noTags: 'The session choosing tags chose none for this page.',
    tagsChosen: (tags: string) => `Tags chosen: ${tags}`,
    shared: (url: string) => `Shared: ${url}`,
    prLinked: (n: number | undefined, pr: string) => `Added the demo’s link to the description of pull request #${n}. ${pr}`,
    prNotLinked: (n: number | undefined, why: string) => `Did not add the demo’s link to pull request #${n}: ${why}`,
    prCommented: (n: number | undefined, url: string) => `Commented the demo’s link on PR #${n}. ${url}`,
    prNotCommented: (n: number | undefined, why: string) => `Did not comment the demo’s link on PR #${n}: ${why}`,
    prComment: (artifact: boolean, url: string) => `${artifact ? 'Demo page' : 'Demo video'}: ${url}`,
    notWithdrawnNoShare: 'Not withdrawn: the task’s repository no longer shares demos.',
    withdrawn: 'The page is withdrawn.',
    pageIncomplete: 'The page lacks a title, a text or the demo’s directory.',
    fileMissing: (file: string, dir: string) => `${file} is missing in ${dir}.`,
    fileTooLarge: (file: string, mib: string, max: string) => `${file} is ${mib} MiB; the site takes at most ${max} MiB per file.`,
    siteLacks: (dir: string, slugs: string[]) =>
      `Not deployed: ${dir} lacks ${slugs.length === 1 ? 'a page' : `${slugs.length} pages`} Obeya has as shared (${slugs.join(', ')}); a deploy would take ${slugs.length === 1 ? 'it' : 'them'} offline. Restore the directory first.`,
    envMissing: (file: string) => `${file} is missing on this machine.`,
    deployFailed: (code: number) => `The site’s deploy failed (exit code ${code}).`,
    notWithdrawn: (why: string) => `Not withdrawn: ${why}`,
    manifestUnreadable: (url: string, why: string) =>
      `The site’s manifest could not be read (${url}: ${why}). Without it a deploy might take pages other machines shared offline.`,
    loginWall: (status: number) => `HTTP ${status}, a redirect to a login; the site’s headers are missing or wrong`,
    notManifest: 'not a manifest',
    headerKey: (key: string, header: string) => `The site’s header ${header} needs ${key}, which the site’s env file lacks.`,
    pulling: (pages: number, mib: string) => `Downloading ${pages === 1 ? 'a page' : `${pages} pages`} other machines shared from the site (${mib} MiB) …`,
    pulled: (done: number, of: number) => `Downloaded ${done} of ${of} pages.`,
    downloadFailed: (file: string, why: string) => `${file} could not be downloaded from the site (${why}).`,
    downloadBad: (file: string) => `${file} from the site does not match its manifest.`,
    pageKept: (file: string, here: boolean) =>
      `${file} from the site does not match its manifest, even without what the host adds itself. ${here ? 'This page goes out as this machine has it' : 'This deploy goes without this page'}; the machine that shared it deploys it again once it notices.`,
    isolated: (n: number) => `Secured older pages with artifacts (${n}): at their own address too, the artifacts now run in the sandbox only.`,
    cameBetween: 'Another machine’s deploy came in between; one more round.',
    toolAfresh: (pkg: string) => `The cached copy of ${pkg} was incomplete; installing it afresh and deploying again.`,
    lostTwice: 'Another machine’s deploy came in between twice; the site does not show the change. Please try again.',
    notSeenYet: 'The site does not show the new state yet; the next deploy checks again.',
    withdrawnElsewhere: (machine: string) => `The page was withdrawn on another machine (${machine}); the link is gone.`,
    restored: 'The page was missing on the site: another machine’s deploy had taken it offline. Obeya deployed it again.',
    notRestored: (why: string) => `The page is missing on the site (another machine’s deploy took it offline) and was not deployed again: ${why}`,
    exported: (zip: boolean, name: string) => `Exported as ${zip ? 'ZIP' : 'HTML file'}: ${name}`,
    rebuilt: (language: 'de' | 'en') =>
      `The demo was narrated anew in its directory, in ${language === 'en' ? 'English' : 'German'}: the task shows it with its new chapters, and its page’s text is written again when it is shared.`,
    prLine: (html: boolean) => (html ? 'Demo page' : 'Demo video'),
  },
  welcome: {
    title: 'First task: change something small',
    body: 'Write into this card what an agent should do in this repository, for example: “Add to the README how to start the project.” Then “Start agent”: it works on a branch of its own, asks when something is not its to decide, and shows you a demo at the end. You approve it or write what is still missing.\n\nMore tasks come from “+ New task”, or you say them: hold Space and speak. “Configuration” → “Check setup” checks again later what Obeya needs on this machine.',
  },
  welcomeEmpty: {
    title: 'First task: describe what to build',
    body: 'This repository is still empty. Write into this card what you want to build here: what for, for whom, and what the first version must do, for example: “A web app in which our club books hall times. To begin with only: see the free times and book one.” Then “Discuss as an idea”: an agent asks about what is still open (platform, technology, scope), shows variants or a prototype, and “Build it like this” has the first version built. If you already know exactly what you want, “Start agent” works right away too. The agent that builds the first version also sets up the repository: a CLAUDE.md on how to work in it, and the settings with which Obeya starts and demos the app.\n\nMore tasks come from “+ New task”, or you say them: hold Space and speak. “Configuration” → “Check setup” checks again later what Obeya needs on this machine.',
  },
  adapterSetup: {
    title: (repo: string) => `Set up Obeya for ${repo}`,
    body: "With the skill `obeya:settings`, fill in this repository's settings for everyone (`.obeya/settings.json`, shown in the configuration under “Settings” as “from the repository”): which checks run, how work lands, how an agent runs the app (starting it, after a change, for a demo), how Obeya stops it, and where the plan docs are that Obeya shows as projects. If the repository still has a `.obeya/adapter/`, move what it says into the settings and delete it. Ask me what you cannot find out in the repository (login, test data).",
    reason: (repo: string) => `Obeya does not know yet how the app of ${repo} starts, which checks run or how an agent runs it for a demo.`,
  },
  themeCard: {
    title: (repo: string) => `Demo pages of ${repo} in the project's look`,
    body: "With the skill `obeya:theme`, write a `.obeya/theme.css` for this repository's shared demo pages: the colour variables for light and dark, with comments on what each one colours and where a logo goes, derived from the repository's own look (the colours in its app's CSS, a logo file) where it has one. Your demo shows a shared demo page and the overview in the project's colours, light and dark, beside Obeya's own look.",
    reason: (repo: string) => `The shared demo pages of ${repo} look like Obeya's own; a .obeya/theme.css gives them the project's colours and logo.`,
  },
  preparePlanDoc: {
    title: (file: string) => `Prepare ${file.slice(file.lastIndexOf('/') + 1)} as a project`,
    body: (file: string) =>
      `Prepare \`${file}\` so that Obeya shows it as a project. Obeya reads a plan doc as a project when a checklist stands under \`## Workstreams\` (or \`## Arbeitspakete\`): each top-level item is a workstream (\`- [ ] **W1:** Title. Details\`), a package that can land on its own, and a ticked one has landed. The project's goal is the first paragraph under \`## Goal\` (or \`## Ziel\`).\n\nAdd the checklist, and the goal if it is missing, in the doc's own style, from what it plans. If the doc already keeps its tasks under another heading (Tasks, Milestones, Phases), that becomes the checklist instead of a copy of it. Tick what is already done; if everything is, tell me, since a project whose workstreams are all ticked goes straight to the archive. The rest of the text stays, and nothing of it is built.`,
  },
  notOwner: {
    title: 'Not signed in · Obeya',
    heading: 'This browser is not signed in to Obeya',
    how: 'Open the link Obeya prints in its terminal when it starts (“Obeya … on http://127.0.0.1:…/login?token=…”). It holds until Obeya restarts; then Obeya prints a new one, and also when you start it again while it runs. In the app, “Open in browser” (in the settings) opens Obeya signed in in the browser.',
    used: 'This link no longer holds: Obeya has restarted since, or it was for a single browser.',
  },
  notPaired: {
    title: 'Not connected · Obeya',
    heading: 'This device is not connected to Obeya',
    how: "On the computer Obeya runs on: the phone icon at the top of the bar, then scan the QR code with this device's camera. Or type the code shown there here:",
    code: 'Code',
    pair: 'Connect',
    wrong: 'This code is wrong or has expired. “Connect a phone” on the computer shows a new one.',
  },
  push: {
    demo: 'Demo ready',
    review: 'Ready for review',
    answered: 'The agent answered',
    question: 'A question for you',
    stuck: 'The agent is stuck',
    landing: 'Landing failed',
    proposal: 'Proposal from an agent',
    superseded: 'Withdrawn or replaced by its agent',
    pr: 'A PR waits for you',
    idea: 'Idea · your turn',
    several: (n: number) => `${n} cards wait for you`,
  },
};

/** What became of a fork's copy of the original's main branch when a card started on it (`UpstreamStart.mirror` in the server). */
export interface UpstreamMirror {
  updated?: true;
  diverged?: true;
  checkedOut?: true;
  pushed?: true;
  pushProblem?: string;
}

export const MESSAGES: Record<Language, Messages> = { de, en };

/** Until when a card is snoozed, in the words of `m`: a time, or the card it waits on (with a time, when it has one too). */
export const snoozeTerm = (m: Messages, s: Snooze) => {
  const at = s.until ? m.at(Date.parse(s.until)) : undefined;
  return s.on ? m.worker.awaits(s.on.title, s.on.state, at) : s.contributor ? m.worker.contributorNext(s.contributor.author, at) : at!;
};

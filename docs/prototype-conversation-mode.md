# Prototype: conversation mode

You speak without a key, Obeya answers by voice, and the agents go on working. It covers the whole
canvas: a small fast model knows every card, and what you want done goes where it goes today, to the
agent of the open card, else to the Coordinator. Dictating with Space or the microphone button is
unchanged; the conversation does not listen meanwhile.

This is a throwaway: no tests, German voice only, desktop page only.

## Setup

Nothing to install by hand on a machine that has `uv` and `ffmpeg`, and a Claude login.

- **Turn it on:** "Conversation mode" left of the microphone button. The first time, `uv` fetches
  PyTorch and the voice (Thorsten-Voice/Kokoro, about 1 GB in all); after that it is ready in 4 to 17
  seconds. The microphone is open, and the red dot shows, until you switch it off.
- **Bridge sound:** „Moment.“ when nothing has been heard 2 seconds after your sentence. On by default;
  the checkbox in the panel turns it off.
- **Voice:** Kokoro; where it does not start, the Piper voice Obeya's demo settings install.
  `OBEYA_TALK_VOICE=piper` takes Piper from the start.
- **Measured turns:** one line each in `conversation.jsonl` in Obeya's home, all times in
  milliseconds from the end of your sentence: who spoke, transcript, who got it, `transcribed`,
  `firstToken`, `firstSentence`, `firstSpeech` (audio ready), `firstSound` (heard), `bridge`.

## Try it over loudspeakers

Questions, answers and cutting in work in headless Chrome and in headless WebKit, the engine of the
Mac app, with a microphone fed from recordings. What real loudspeakers do to it could not be tested
without sound. Headphones off, then:

```bash
cd ~/.obeya/workspaces/obeya/604e6c95
bun scripts/try-conversation.ts chrome   # then: app
```

It opens a scratch canvas with real agents; your own Obeya is not touched. `app` builds the Mac
app's window first, which takes a few minutes once; macOS may ask for the microphone in the terminal's name.

1. Turn on "Gesprächsmodus" and wait for "Mikrofon offen".
2. **Echo:** say „Erzähl mir zu jeder Karte ein bisschen mehr.“ and stay silent. Obeya should speak to
   the end. If it stops by itself or answers its own words, it hears itself.
3. **Cutting in:** the same, and after two seconds say „Moment, was ist beim Login offen?“. It should
   fall silent within your first word.
4. **Cough or knock** while it speaks: it may pause, and should go on.
5. **Volume:** repeat 2 and 3 at the volume you normally use and at full volume.
6. **Dropouts** (the app above all): does its voice stutter when the mode starts, or a demo video
   playing beside it?
7. **An agent:** start "Rückgabe", open it, say „Schreib dazu, dass auch reduzierte Ware
   zurückgegeben werden kann.“, and wait until Obeya says it is done. Then „Gib die Karte bitte frei.“ and „Ja.“

`bun scripts/try-conversation.ts log` lists the turns with their times; what Obeya heard of itself
stands there as "you".

## Latency

From the end of the sentence to the first sound, 12 spoken questions each, on an M4 Pro with other
agents at work (load 7 to 45), the server at the low priority agents run at. Median (range):

| | Transcribed | First word of Haiku | Audio ready | Bridge sound | **Answer heard** |
|---|---|---|---|---|---|
| Haiku starts once the sentence is over (0.5 s pause) | 0.59 s | 1.35 s | 1.64 s | – | **1.68 s** (1.57–1.83) |
| Haiku starts after 0.19 s of silence, the sentence is over after 0.7 s | 0.29 s | 1.03 s | 1.37 s | – | **1.40 s** (1.18–1.82) |
| The same with a bridge sound at once (tried, dropped) | 0.29 s | 1.01 s | 1.41 s | 0.67 s | **1.56 s** (1.41–1.78) |

- **Under one second** comes only an answer that needs no model ("Yes" to a question: 0.87 s), and
  came a bridge sound played at once.
- **The early start is the biggest gain.** Haiku begins on what may be the whole sentence; nothing
  is spoken or passed on before the pause confirms it, and if you speak on, it is dropped. So the
  pause can be longer (0.7 s instead of 0.5 s) at no cost, and cuts off fewer thoughts. Its price is
  an extra Haiku answer for a pause in the middle of a sentence.
- **A bridge sound at once cost 0.15 s**: the answer waited until „Moment.“ was over. So it now comes
  only where an answer is slow, after 2 seconds (owner's choice). Checked by holding the voice up for
  some seconds: „Moment.“ after 2.0 s, and none before answers that took 1.3 and 1.4 s.
- **The rest is Haiku:** about 0.7 s to its first word. Transcribing takes 0.1 s, speaking a
  sentence 0.15 to 0.3 s.
- With the machine overloaded (load above 80) the first sound took 2.3 to 4.5 s.

## How it works

- `src/ui/converse.tsx`: the open microphone, Silero VAD (the v6 model in `@ricky0123/vad-web`
  0.0.31), pausing the sound at the first sign of speech. A cough lets it go on, words drop it.
- `src/server/converse.ts`: one Haiku 5.5 session per conversation. Each reply starts with a tag
  saying where the words go; the server acts on it. Your own words are passed on, never a rewording,
  and "passed on" is said by the server once it has happened.
- **Approving, stopping, deleting:** Haiku only names the card. The server reads out that card and
  acts on a clear yes within 45 seconds; anything else lets it lapse. If the Coordinator comes up with
  such an action, it waits for a yes too. Everything else keeps its undo, also by voice („Nimm das
  zurück“).
- **News:** a question, a handover or a landing is told in one or two sentences, never while you or
  Obeya speak.
- `voice/speak_sidecar.py`: the German voice. The model's weight names are mapped, and a weight
  that does not fit stops the start instead of producing noise.

## Open problems

- **Echo over loudspeakers**, untested (see above). While Obeya speaks, detection is set less
  sensitive, which a quiet voice may not pass.
- **Pauses longer than 0.7 s** still split a sentence. The halves are joined if nothing was spoken or
  passed on yet; after that the second half is a message of its own. Smart Turn was not tried.
- **Very short answers** are misheard at times: „Ja, bitte“ came back as "Yeah, bitter", which now
  counts as a yes.
- **Anyone in the room can say yes.** There is no speaker recognition. Words meant for others mostly
  get no answer, but that is Haiku's judgement.
- **An approval spoken to the open card's agent** by way of a longer sentence may reach the agent,
  which passes it on to Obeya without the spoken yes.
- **Words that contradict an agent's task** can be refused by Claude Code's auto mode: in 2 of 3 runs
  "30 days, not 14", said to an agent at work on a page with 14 days, was blocked as an unwanted
  action, and the agent asked again. Not the conversation's doing: a note reaches a working agent as
  an addition to a tool result, typed ones too, and auto mode seems not to take that for your word.
- **The usage limit** ends the mode with a spoken sentence; written, but not tried at a real limit.
- **Haiku's facts** are only the list of cards. It sometimes adds details nobody asked for.
- **For the real feature:** the voice as ONNX without PyTorch, an English voice, the phone, tests,
  the VAD's files in the compiled app (they come from `node_modules` now), and the conversation in
  the sheet, where it is not kept yet.

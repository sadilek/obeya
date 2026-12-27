# Releasing Obeya

How a version of the app goes out, and the owner's steps it depends on. The builds are described
in [`docs/design/distribution.md`](design/distribution.md) (Builds, App updates).

The Mac apps are signed with a Developer ID and notarised. The Windows installer carries no
signature Windows itself checks (the SignPath Foundation declined for now; a new application is due
in mid-February 2027). Each Windows and Linux package
has a signature with Obeya's own key beside it, and `SHA256SUMS` lists the SHA-256 of every file.

## A release

Every release takes the site along: the hero video is rendered again from the Obeya being
released, and the site's screenshots are taken again with it. When the owner says "Mach ein
Release", the project skill `.claude/skills/release/SKILL.md` goes through these steps in this
order, on an Obeya card or in a terminal; it adds when to ask the owner and what to look at.
The scripts that talk to GitHub act on the checkout's origin as the account that owns it
(`sadilek` for sadilek/obeya, with its gh login, without switching the account gh has active);
other gh calls go through `bun scripts/gh.ts <gh args…>`, which does the same, since the
machine's active account may lack the admin rights a workflow run or a rerun needs.

1. Where things stand: `bun scripts/release-status.ts` prints the last version tag, the commits
   since then that change what runs (the release's notes will be their subjects), the version to
   propose (the next minor one while the version is 0.x), how far GitHub's `main` is behind, the
   latest release and whether `site-media` is still a pre-release, when the site's video went up
   next to the last commit to `src/ui`, whether Obeya's copy of the speech models holds every file
   this version may ask for, and whether the keys are there, where only the signing jobs
   read them (The keys). It ends with what stands in the way and exits with 1 then.
2. The narration (`scripts/hero-video/narration.ts`), read against the UI being released: a
   sentence that no longer holds is reworded before the render, as close to the old wording as it
   can stay. Every changed sentence is synthesised anew in the owner's Qwen3 voice; the others come
   from the clip cache in the render's `.work/`, so the render goes to its default directory `obeya-hero/` in the demo directory (`<demos>`: `~/demos` unless
   the demo settings name another), not a new one. The README's and the site's text is read the same
   way: both name what the release adds that a newcomer should know. Then the narration is
   synthesised (`node scripts/hero-video/render.ts --narration`) and heard by a model that takes
   audio, `node scripts/hero-video/listen.ts`: the synthetic voice now and then repeats a sound,
   cuts a word off or pauses inside a phrase, which the voice's own check, comparing words, does not
   notice. A sentence that several hearings fault is said again on its own
   (`scripts/hero-video/retake.ts`), and the changed clip heard again. This comes before the render,
   since the scenes take their timing from the clips.
3. The video, rendered whole from the release's code, with real agents whose run is recorded
   (`--record`), about ten minutes (`scripts/hero-video/README.md`), and its stills checked for the
   three failures the README names. A take on a busy machine stutters, so the render measures the
   machine first and does not start when it is short of memory or its cores are nearly all busy,
   unless told to (`--ignore-load`): whether to free the machine or render anyway is the owner's
   call. A correction of the scenes after that renders again with the recording played back
   (`--replay`), in a few minutes; a run that went wrong is recorded anew.
   Then from the same render, in the release's checkout:
   - the site's screenshots, `bun scripts/site-shots.ts`, with the first Tipjar demo the render's
     agent left (`<demos>/tipjar-split-the-bill*`; the newest is its shorter second demo, on the
     comments, which the script passes over; where the agent rendered that second demo over the
     first, Obeya's copy of the first is in the render's scratch home,
     `/tmp/obeya-scratch-4730/home/kept-demos/<card>/<handover>/`, whose `index.html` holds the
     chapter times its copy lacks a `chapters.vtt` for: `--demo` names it, `--at` a moment of it
     where the one its chapters pick shows the change badly; the review card's picture takes the
     render's second demo, on the comma as the decimal point (`<demos>/tipjar-*comma*`, else the
     newest `tipjar-split-the-bill*`), or the one `--review-demo` names), into `site/img/`: the desktop ones and the two of the phone view (`phone.png`, `phone-demo.png`), which the README
     shows too (`canvas.png` and the phone's);
   - the video's poster, `node scripts/hero-video/publish.ts --poster-only`
     (it uploads nothing);
   - a copy of `demo.mp4`, `captions.vtt` with the `captions.<language>.vtt` it names (without
     them the card shows no captions), `chapters.vtt` and `review/` in `<demos>/obeya-v<version>/`,
     so that what goes out in step 8 is the video that was looked at, even if the hero video is
     rendered again meanwhile.
4. The version in `package.json` (the app, its settings and the release take it from there),
   committed with the README, the poster and the screenshots. Landing it restarts a running Obeya
   (`package.json` counts as code).
5. `git push origin main`. The tag's commit has to be on GitHub, and the README and the site
   come from `main`.
6. `git tag v<version> main` and `git push origin v<version>` (`git push` alone pushes no tag).
   The tag goes on the tip of the current `main`, not on the version commit, so a release holds
   everything on `main` when it is tagged, also what landed while it was prepared; a tag set
   earlier moves there. The tag must be the version of `package.json`, else the run makes no
   release (its first check fails at once). The build workflow builds every platform without caches,
   checks them, then signs: it notarises the Mac apps (Apple answers within a minute or so), signs
   the updates and the packages, and makes a draft release with the installers, the updates, the
   signatures, `SHA256SUMS`, `latest.json` and notes from the commits since the tag before.
7. The run and the draft: the run of the build workflow for the tag (`bun scripts/gh.ts run list
   --workflow build.yml --branch v<version>`, then `bun scripts/gh.ts run watch <id>`; a run that
   only found no Mac runner starts again by itself within a minute or two, so watch it again; a job
   that failed on something flaky runs again with `bun scripts/gh.ts run rerun <id> --failed`), then
   `bun scripts/release-status.ts draft v<version>`, which checks that the draft holds every
   installer, update and signature, and a `latest.json` of the version that names every platform,
   and prints the notes. It checks the copy of the speech models again, too. A run that fails on the Macs with HTTP 403 needs the owner to accept
   Apple's agreement (Signing the Mac apps).
8. The video: `HERO_OUT=<demos>/obeya-v<version> node scripts/hero-video/publish.ts` uploads it with
   its captions and chapters and runs the Pages workflow, which publishes the poster and the
   screenshots pushed in step 5 along with it.
9. The owner reads the draft and publishes it as the latest release ("Set as the latest release"
   stays ticked). Publishing reaches every installed app, so that click is the owner's. The README's
   and the site's download links go to the latest release; installed apps
   find it at their next start or within six hours, and offer it in their bar. The notes in
   `latest.json` (what the bar shows on hover) are the generated ones, whatever the release's text
   says after an edit. Afterwards `bun scripts/release-status.ts` names the new version as the
   latest release.

The release `site-media` holds the site's video (`scripts/hero-video/`), not a version: it is a
pre-release, so it never becomes the latest release, and its tag does not count as the tag before.

The same goes for the release `models`, Obeya's copy of the speech models it fixes to a revision
(`plugin/lib/pinned_models.json`), which it falls back on where Hugging Face does not deliver one. A
new model or revision there needs `bun scripts/model-copy.ts` before the release: it uploads the
files that are missing. What lies there already stays, since installed versions ask for it.

## The keys

What the build workflow signs with are secrets of the GitHub environment `signing` (Settings →
Environments), not of the repository: every job can read a repository's secrets, while these reach
only the jobs that name the environment, which build nothing. The environment's "Deployment branches
and tags" are limited to the tags `v*`, and a tag ruleset (Settings → Rules → Rulesets, "Tag
ruleset") restricts creating, updating and deleting `refs/tags/v*` to the repository's admins as the
only bypass, so only the owner and what acts with the owner's login set such a tag. Not `main`: what
the Libraries workflow puts there are versions of packages nobody has read, so code on `main` is not
the owner's alone. That workflow installs the fresh packages in a job whose token may write nothing;
the job that pushes to `main` and starts the build workflow installs and runs nothing of them and
takes only the manifests and lockfiles and a checked list of what is left, refusing an update that
brings any other file (`scripts/libraries-land.ts`). `bun scripts/release-status.ts` says when the environment
or the ruleset is missing or open, or when a key is among the repository's secrets as well.

The same goes for a job that comes to the workflow later: one that needs a key names the environment,
gives the secret to the one step that uses it, takes finished files, and installs or builds nothing
from outside. Actions are named by their full commit with the version behind it as a comment. The
Libraries workflow reports newer versions in an issue on Mondays (`scripts/libraries-rest.ts`);
whoever updates them keeps that form, and takes along those that have no version there
(`dtolnay/rust-toolchain`).

No job that may write or publish, or that sees a key, restores anything from the Actions cache: setup-bun
runs there with `no-cache: true`, setup-node without a cache, and nothing else restores one. Any job on
`main` may fill that cache, the Libraries update with its fresh packages among them, and the cache's
rights do not follow the token's `permissions`; what such a job restored would run with its rights
(the Pages workflow's, say, to publish obeya.si). The builds of a version tag use no cache either.
`scripts/workflows.test.ts` checks every workflow for it.

### The updater's key

Installed apps install only what is signed with Obeya's own key pair (Tauri's updater, made with
`tauri signer generate` on 2026-10-08, without a password). The same key signs the packages people
install by hand (Checking a download).

- The public key is in `app/tauri.conf.json` (`plugins.updater.pubkey`); every app carries it.
- The private key is `~/.tauri/obeya.key` on the owner's Mac. Keep a copy in a password manager:
  without it no update reaches the apps that are installed, which would then have to install the
  next version by hand.
- The build workflow signs with the secret `TAURI_SIGNING_PRIVATE_KEY`, the file's content
  (`gh secret set TAURI_SIGNING_PRIVATE_KEY --env signing --repo sadilek/obeya < ~/.tauri/obeya.key`).
  Without it, or with a key that does not fit the public one in the app, the run fails before the
  release.

A key that is lost or got out is replaced by a new pair whose public key goes into
`app/tauri.conf.json`, `site/code-signing/index.html` and Checking a download below; apps installed before still trust the old one, so the release with the
new key has to be installed by hand once (say so in its notes).

### Checking a download

Each Windows and Linux package has its signature beside it in the release, `<package>.minisig`, for
[minisign](https://jedisct1.github.io/minisign/). With both in one folder:

```sh
minisign -Vm Obeya-Windows-x64-setup.exe -P RWRqWWabq/zc0ze1YwFD1F5c9Gvz+OzYROZ67gVs392MG5ptee/G5jLE
```

It prints "Signature and comment signature verified" and a comment with the file's name and version,
which the signature covers too: an older package passed off as the new one shows there. obeya.si's
code signing policy page (`site/code-signing/index.html`) tells users the same.

## Signing the Mac apps

The job `sign-mac` signs and notarises them (`scripts/sign-mac.ts`) with four secrets of the
environment `signing`, five with a team key (The keys; `gh secret set <NAME> --env signing --repo
sadilek/obeya` reads the value from standard input). A tag fails on the Macs while one is missing.

### Membership and agreement

The Developer ID needs a membership in the Apple Developer Program (99 USD a year). Apple's API
refuses notarisation ("A required agreement is missing or has expired", HTTP 403) until the
account holder has accepted the newest Program License Agreement: it shows as a banner on
<https://developer.apple.com/account> and in App Store Connect under Business. Apple renews it
now and then, and a release fails the same way until it is accepted again.

### The Developer ID Application certificate

1. Make it, if the keychain has none (`security find-identity -v -p codesigning` lists a
   "Developer ID Application: …"): in Xcode, Settings → Accounts → the team → Manage
   Certificates → + → Developer ID Application (only the account holder may), or on
   <https://developer.apple.com/account/resources/certificates> with a certificate signing
   request from Keychain Access (Certificate Assistant → Request a Certificate from a Certificate
   Authority, saved to disk).
2. Export it with its private key: Keychain Access → login → My Certificates → the
   "Developer ID Application: …" entry → Export → `.p12`, with a password. The `.p12` format is
   offered only for the certificate with its private key (the entry under My Certificates, the
   key folded under it); under Certificates it is greyed out. Exported from the key's row instead,
   the file holds the key without the certificate, and signing fails with "holds no valid Developer
   ID Application certificate". `openssl pkcs12 -info -noout -in obeya.p12` lists what the file holds: a
   "Certificate bag" and a "Shrouded Keybag".
3. Secrets:
   - `APPLE_CERTIFICATE`: the `.p12` in base64, `base64 -i obeya.p12 | gh secret set APPLE_CERTIFICATE --env signing --repo sadilek/obeya`
   - `APPLE_CERTIFICATE_PASSWORD`: the export's password.
4. Delete the `.p12` file. The certificate is valid for five years; apps signed and notarised
   before it expires keep opening (the signature carries a timestamp). A new one goes into the
   two secrets the same way (`security find-certificate -c "Developer ID Application" -p | openssl x509 -noout -enddate`
   says when it ends).

### The App Store Connect API key, for notarisation

1. On <https://appstoreconnect.apple.com/access/integrations/api>: a team key (Team Keys → +,
   access "Developer"), or an individual key (Individual Keys, for the account's own user).
   Download the `.p8` (Apple offers it once) and note its key ID; for a team key also the Issuer
   ID above the list.
2. Secrets:
   - `APPLE_NOTARY_KEY`: the `.p8`'s contents, `gh secret set APPLE_NOTARY_KEY --env signing --repo sadilek/obeya < AuthKey_XXXXXXXXXX.p8`
   - `APPLE_NOTARY_KEY_ID`: the key ID.
   - `APPLE_NOTARY_ISSUER`: the Issuer ID, for a team key only.
3. Keep the `.p8` somewhere safe (`~/.appstoreconnect/private_keys/` is where Apple's tools look)
   or delete it; Apple does not offer it again, a lost one is revoked and replaced.

### Trying it before a release

`bun scripts/try-signing.ts` tags GitHub's `main` as `v<version>-try`, runs the build workflow on that
tag with "sign" (such a tag starts no run by itself), follows the run and deletes the tag. Everything
is signed as on a tag, without a release, and the jobs `sign-mac` end with Gatekeeper's verdict,
`source=Notarized Developer ID`. A run takes about half an hour. What it signs is GitHub's `main`, the
Libraries workflow's updates included, as a release does. On a Mac, with the certificate in the keychain:

```sh
bun run build:app && bun scripts/release.ts collect darwin-arm64 built
APPLE_SIGNING_IDENTITY="Developer ID Application: Name (TEAMID)" \
APPLE_NOTARY_KEY=~/.appstoreconnect/private_keys/AuthKey_XXXXXXXXXX.p8 \
APPLE_NOTARY_KEY_ID=XXXXXXXXXX APPLE_NOTARY_ISSUER=<issuer, team key only> \
node scripts/sign-mac.ts built/Obeya-macOS-arm64.dmg signed
```

## Windows and Linux

Signed with Obeya's own key (Checking a download), which neither system knows: SmartScreen warns about
the Windows installer until it has a reputation ("More info", then "Run anyway"), which the site and
the README say.

### The SignPath Foundation

The Windows certificate is to come from the SignPath Foundation: free for open-source projects,
issued in the Foundation's name, the key in SignPath's HSM, each release signed from a GitHub
Actions build after an approver has approved its signing request. Its conditions (<https://signpath.org/terms>) as they bear on Obeya:

- **Every component under an OSI licence, nothing proprietary.** The server (`obeya.exe` in the
  installer) has Anthropic's Claude Agent SDK compiled into it, whose licence is "© Anthropic PBC.
  All rights reserved"; Claude Code itself is not shipped. The application says so up front. If
  SignPath declines because of it, Obeya takes a certificate of its own (below); dropping the SDK
  to qualify was rejected (`docs/design/distribution.md`, Decisions).
- **Reputation** for downloadable programs: SignPath's judgement, without a threshold (below).
- **A code signing policy** on the home page and the download and release pages, under that
  name: `site/code-signing/index.html` (obeya.si/code-signing/), linked from the site's download
  section and footer, the README's download section and the notes of every release
  (`build.yml`). It has the sentence SignPath prescribes ("Free code signing provided by
  SignPath.io, certificate by SignPath Foundation"), the team's roles and the privacy statement:
  what Obeya connects to and when. It says the Windows installer is not signed until the
  application is accepted; that sentence goes once a signed release is out.
- **Multi-factor authentication** for every team member, on GitHub and on SignPath.
- **Signed are only our own builds**, made from the repository by GitHub Actions; product name and
  version are set on every signed file and enforced by SignPath's artifact configuration.

The state (2026-12-17): applied for after v0.5.0 (2026-10-19), when the repository was two weeks
old with 7 stars; declined on 2026-11-16 for too little public visibility. Asked on 2026-12-15
(at 78 stars, 10 forks, merged pull requests from six outside contributors, listed in AppImage's
and AM's catalogues and in awesome-ai-tools) whether the SDK rules Obeya out and what is still
missing, SignPath answered on 2026-12-16 without addressing the SDK: a decline "does not mean the
project is unsuitable in general". What it weighs, with "particular emphasis on independent
recognition outside the project's own promotional channels":

- community adoption: stars, forks, downloads, active contributors, user engagement;
- third-party references: independent articles, reviews, blog posts, YouTube videos;
- community discussions: Reddit, Stack Overflow, relevant forums;
- institutional backing: documented use or support by organisations or universities;
- sustained development: regular releases, maintenance, community contributions.

There is no waiting period; it suggests reapplying "in a few weeks or months". Next attempt: in
mid-February 2027 (the owner's choice), with those signals gathered as links and the SDK disclosed
again. Its paid subscription, which SignPath offers instead, costs from $500 a year for 20 release
signings (2026).

After an acceptance: SignPath creates an account for the applicant (turn on MFA there), then the
build workflow submits the unsigned installer and the programs in it through SignPath's GitHub
action (`signpath/github-action-submit-signing-request`) and waits for the approved, signed
result, between the jobs `build` and `sign`, so that the updater's signature is made over it. `obeya.exe` carries Bun's metadata unless
`bun build --compile` sets its own (`--windows-title`, `--windows-version` …). The sentence on the
policy page, the site, the README and the release notes about the unsigned installer go.

If SignPath declines: a certificate in the owner's name. Microsoft's Artifact Signing ($10 a month)
takes individuals only in the US and Canada (2026); Certum's "Open Source Code Signing" in its
SimplySign cloud costs €49 a year, shows "Open Source Developer, Daniel Sadilek", and asks for a
code from its phone app for every signing session, which makes signing in GitHub Actions awkward;
CAs with CI signing cost about €200–500 a year. SmartScreen's reputation has to grow with any new
certificate.

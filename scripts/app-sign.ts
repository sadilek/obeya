// The code-signing identity the installed checkout app is signed with on a Mac (scripts/app.ts).
// Signed ad hoc, every build of the shell had a signature of its own, and macOS no longer matched the
// permissions given to the one before (microphone, local network); signed with a certificate, the
// app's designated requirement names the certificate instead of the build, so they carry over.

/** The identity of `security find-identity -v -p codesigning`'s output to sign with: an "Apple
 * Development" certificate before a "Developer ID Application" one, by its SHA-1 hash, which stays
 * unambiguous where two certificates share a name (a renewed one beside the old). None: ad hoc. */
export function pickIdentity(found: string): string | undefined {
  const valid = [...found.matchAll(/^\s*\d+\)\s+([0-9A-F]{40})\s+"([^"]+)"/gm)].map(([, hash, name]) => ({ hash: hash!, name: name! }));
  for (const kind of ['Apple Development:', 'Developer ID Application:']) {
    const identity = valid.find((v) => v.name.startsWith(kind));
    if (identity) return identity.hash;
  }
  return undefined;
}

/** The identity to sign with from this Mac's keychains, if there is one. */
export function signingIdentity(): string | undefined {
  const found = Bun.spawnSync(['security', 'find-identity', '-v', '-p', 'codesigning'], { stdout: 'pipe', stderr: 'ignore' });
  return found.exitCode === 0 ? pickIdentity(found.stdout.toString()) : undefined;
}

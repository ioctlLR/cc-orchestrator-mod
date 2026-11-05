// A release's manifest, RELEASE.json at its root, and its version string (STEP-7-PLAN §2.2; G532, G535).

export interface ReleaseManifest {
  version: string;            // `${yyyymmdd UTC}-${commit.slice(0, 12)}` (G532)
  commit: string;             // the repo's HEAD, 40 hex
  esa_commit: string;         // VENDORED.json commit, equal to package.json config.esa_commit
  claude: string;             // as `bin/claude --version` printed it
  pi: string;                 // as `pi --version` printed it, equal to config.pi_version
  fd: string; rg: string;     // versions as printed; recorded, not pinned (G535)
  node: string;               // the release node's process.version at stage time
  node_abi: string;           // its process.versions.modules, which the addon was built for
  schema_version: number;     // SCHEMA_VERSION of this fleetd (G538)
  staged_at: string;          // ISO
}

/** `<UTC yyyymmdd>-<first 12 hex>`; the version names a directory, so it is exactly one commit (G532). */
export function releaseVersion(commit: string, at: Date): string {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a commit: ${JSON.stringify(commit)}`);
  return `${at.toISOString().slice(0, 10).replaceAll('-', '')}-${commit.slice(0, 12)}`;
}

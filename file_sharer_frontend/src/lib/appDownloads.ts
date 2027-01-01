export const REPOSITORY_URL = 'https://github.com/Utkarsh-Awasthi08/PeerLink';
export const RELEASE_TAG = 'v0.1.0-preview.1';
export const RELEASE_URL = `${REPOSITORY_URL}/releases/tag/${RELEASE_TAG}`;
export const RELEASES_URL = `${REPOSITORY_URL}/releases`;
export const RELEASE_API_URL = `https://api.github.com/repos/Utkarsh-Awasthi08/PeerLink/releases/tags/${RELEASE_TAG}`;

export const APPS = [
  {
    platform: 'macOS',
    version: '0.1.2',
    requirements: 'macOS 13+ · Apple silicon (M1 or newer)',
    asset: 'PeerLink-macOS-arm64.dmg',
    format: 'Disk image (.dmg)',
    instructions: 'Open the disk image and drag PeerLink to Applications. This preview is ad-hoc signed and not notarized; macOS may block it.',
  },
  {
    platform: 'Windows',
    version: '0.1.0',
    requirements: 'Windows 10/11 · 64-bit (x64)',
    asset: 'PeerLink-Windows-x64.zip',
    format: 'Portable app (.zip)',
    instructions: 'Extract the entire ZIP and open PeerLink.exe inside the PeerLink folder. No separate Java installation is required. Windows may warn about the unsigned app.',
  },
  {
    platform: 'Android',
    version: '0.1.0',
    requirements: 'Android 10+',
    asset: 'PeerLink-Android.apk',
    format: 'Android package (.apk)',
    instructions: 'Open the APK on your phone. Android may ask permission to install from that source. This preview is debug-signed; upgrading to a release-signed build may require uninstalling it first.',
  },
] as const;

export const CHECKSUM_ASSET = 'SHA256SUMS.txt';
type AssetName = typeof APPS[number]['asset'] | typeof CHECKSUM_ASSET;
type ReleaseAsset = { name: AssetName; url: string; size: number };
export type ReleaseAssets = Record<AssetName, ReleaseAsset>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Publish links only for the complete, explicitly pinned public release. */
export function parseReleaseAssets(release: unknown): ReleaseAssets | null {
  if (!isRecord(release) || release.tag_name !== RELEASE_TAG || release.draft !== false ||
      !Array.isArray(release.assets)) return null;

  const found: Partial<ReleaseAssets> = {};
  const required: AssetName[] = [...APPS.map(app => app.asset), CHECKSUM_ASSET];
  for (const name of required) {
    const matches = release.assets.filter(asset => isRecord(asset) && asset.name === name);
    if (matches.length !== 1) return null;
    const asset = matches[0];
    const url = `${REPOSITORY_URL}/releases/download/${RELEASE_TAG}/${name}`;
    if (asset.state !== 'uploaded' || asset.browser_download_url !== url ||
        typeof asset.size !== 'number' || !Number.isSafeInteger(asset.size) || asset.size <= 0) return null;
    found[name] = { name, url, size: asset.size };
  }
  return found as ReleaseAssets;
}

/** Network/cache errors do not prevent the download page or transfer site from loading. */
export async function getReleaseAssets(fetcher: typeof fetch = fetch): Promise<ReleaseAssets | null> {
  try {
    const response = await fetcher(RELEASE_API_URL, {
      headers: { Accept: 'application/vnd.github+json' },
      next: { revalidate: 300 },
      signal: AbortSignal.timeout(5000),
    });
    return response.ok ? parseReleaseAssets(await response.json()) : null;
  } catch {
    return null;
  }
}

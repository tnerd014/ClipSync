// Play-Store-safe GitHub Releases update checker for Windows PC and direct GitHub APKs.
// On Play Store .aab builds (VITE_PLAY_STORE_BUILD=true), external update checks are disabled
// at compile time to comply with Google Play's Device and Network Abuse policy.

export const IS_PLAY_STORE_BUILD = import.meta.env.VITE_PLAY_STORE_BUILD === 'true';

const BUILD_APP_VERSION = String(import.meta.env.VITE_APP_VERSION || '1.0.0')
  .trim()
  .replace(/^v/i, '');

const BUILD_GITHUB_REPO = String(import.meta.env.VITE_GITHUB_REPO || '').trim();

const STORAGE_KEY_REPO = 'notejotter_github_repo';
const STORAGE_KEY_SKIPPED = 'notejotter_skipped_version';

const TRUSTED_GITHUB_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

export interface UpdateReleaseInfo {
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  releaseName: string;
  releaseUrl: string;
  downloadUrl: string;
  assetName: string | null;
  publishedAt: string | null;
  highlights: string[];
  isSkipped: boolean;
}

export type UpdateCheckResult =
  | { status: 'disabled' }
  | { status: 'unconfigured'; currentVersion: string }
  | { status: 'up-to-date'; currentVersion: string; latestVersion: string }
  | { status: 'update-available'; release: UpdateReleaseInfo }
  | { status: 'offline'; currentVersion: string }
  | { status: 'error'; currentVersion: string; message: string };

export function getBuildAppVersion(): string {
  return BUILD_APP_VERSION || '1.0.0';
}

export function isTrustedGitHubUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return TRUSTED_GITHUB_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseGitHubRepo(input: string): string | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() !== 'github.com') return null;
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts.length < 2) return null;
      candidate = `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
    } catch {
      return null;
    }
  } else {
    candidate = candidate.replace(/^github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
    const parts = candidate.split('/').filter(Boolean);
    if (parts.length >= 2) {
      candidate = `${parts[0]}/${parts[1]}`;
    }
  }

  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(candidate) ? candidate : null;
}

export function getConfiguredGitHubRepo(): string {
  if (IS_PLAY_STORE_BUILD) return '';
  // Official builds lock the update repository at compile time so localStorage cannot redirect updates
  const builtIn = parseGitHubRepo(BUILD_GITHUB_REPO);
  if (builtIn) return builtIn;
  try {
    const saved = localStorage.getItem(STORAGE_KEY_REPO);
    if (saved) {
      const parsed = parseGitHubRepo(saved);
      if (parsed) return parsed;
    }
  } catch {}
  return '';
}

export function setConfiguredGitHubRepo(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    try {
      localStorage.removeItem(STORAGE_KEY_REPO);
    } catch {}
    return parseGitHubRepo(BUILD_GITHUB_REPO);
  }
  const parsed = parseGitHubRepo(trimmed);
  if (!parsed) return null;
  try {
    localStorage.setItem(STORAGE_KEY_REPO, parsed);
  } catch {}
  return parsed;
}

export function getSkippedVersion(): string {
  try {
    return (localStorage.getItem(STORAGE_KEY_SKIPPED) || '').trim().replace(/^v/i, '');
  } catch {
    return '';
  }
}

export function setSkippedVersion(version: string): void {
  const clean = (version || '').trim().replace(/^v/i, '');
  if (!clean) return;
  try {
    localStorage.setItem(STORAGE_KEY_SKIPPED, clean);
  } catch {}
}

export function clearSkippedVersion(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_SKIPPED);
  } catch {}
}

export function normalizeVersion(raw: string): string {
  return (raw || '').trim().replace(/^v/i, '').split(/[-+]/)[0] || '0.0.0';
}

export function compareSemver(a: string, b: string): number {
  const pa = normalizeVersion(a)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

function extractPlainHighlights(body: unknown): string[] {
  if (typeof body !== 'string' || !body.trim()) return [];
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*•]\s+/.test(line))
    .map((line) =>
      line
        .replace(/^[-*•]\s+/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .trim()
    )
    .filter((line) => line.length > 0 && !/^(Windows Desktop|Android Mobile):/i.test(line));
  return lines.slice(0, 4);
}

export async function checkForGitHubUpdate(
  platform: 'windows' | 'android',
  repoOverride?: string,
  currentVersionOverride?: string
): Promise<UpdateCheckResult> {
  if (IS_PLAY_STORE_BUILD) {
    return { status: 'disabled' };
  }

  const currentVersion = normalizeVersion(currentVersionOverride || BUILD_APP_VERSION);
  const repo = repoOverride ? parseGitHubRepo(repoOverride) : getConfiguredGitHubRepo();

  if (!repo) {
    return { status: 'unconfigured', currentVersion };
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { status: 'offline', currentVersion };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 6500);

  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
      },
      cache: 'no-store',
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (res.status === 404) {
      return { status: 'error', currentVersion, message: 'No published release found' };
    }
    if (res.status === 403) {
      return { status: 'error', currentVersion, message: 'Rate limited — try again soon' };
    }
    if (!res.ok) {
      return { status: 'error', currentVersion, message: 'Could not reach GitHub Releases' };
    }

    const data = await res.json();
    const tagName = typeof data?.tag_name === 'string' ? data.tag_name.trim() : '';
    const latestVersion = normalizeVersion(tagName);
    if (!tagName || !latestVersion || latestVersion === '0.0.0') {
      return { status: 'error', currentVersion, message: 'Invalid release tag' };
    }

    const releaseUrl =
      typeof data?.html_url === 'string' && isTrustedGitHubUrl(data.html_url)
        ? data.html_url
        : `https://github.com/${repo}/releases/latest`;

    if (compareSemver(latestVersion, currentVersion) <= 0) {
      return { status: 'up-to-date', currentVersion, latestVersion };
    }

    const assets: Array<{ name?: string; browser_download_url?: string }> = Array.isArray(
      data?.assets
    )
      ? data.assets
      : [];

    const preferredExt = platform === 'windows' ? '.exe' : '.apk';
    const matchedAsset = assets.find(
      (a) =>
        typeof a?.name === 'string' &&
        a.name.toLowerCase().endsWith(preferredExt) &&
        typeof a?.browser_download_url === 'string' &&
        isTrustedGitHubUrl(a.browser_download_url)
    );

    const downloadUrl = matchedAsset?.browser_download_url || releaseUrl;
    const skipped = getSkippedVersion();
    const isSkipped = Boolean(skipped && compareSemver(latestVersion, skipped) === 0);

    return {
      status: 'update-available',
      release: {
        currentVersion,
        latestVersion,
        tagName,
        releaseName:
          typeof data?.name === 'string' && data.name.trim() ? data.name.trim() : `v${latestVersion}`,
        releaseUrl,
        downloadUrl,
        assetName: matchedAsset?.name || null,
        publishedAt: typeof data?.published_at === 'string' ? data.published_at : null,
        highlights: extractPlainHighlights(data?.body),
        isSkipped,
      },
    };
  } catch {
    clearTimeout(timeoutId);
    return { status: 'offline', currentVersion };
  }
}

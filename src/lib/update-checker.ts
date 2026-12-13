export const APP_VERSION = "0.1.0";
export const RELEASES_API_URL =
  "https://api.github.com/repos/alfabytes/dbtinker/releases/latest";

export interface UpdateCheckResult {
  status: "up-to-date" | "update-available" | "unavailable";
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  message: string;
}

function parseSemver(version: string): [number, number, number] {
  const cleaned = version.trim().replace(/^v/i, "").split("-")[0] ?? "";
  const [major = 0, minor = 0, patch = 0] = cleaned
    .split(".")
    .map((part) => {
      const n = Number.parseInt(part, 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    });
  return [major, minor, patch];
}

/**
 * Returns -1 if a < b, 0 if a === b, 1 if a > b.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! < pb[i]!) return -1;
    if (pa[i]! > pb[i]!) return 1;
  }
  return 0;
}

export async function checkForUpdates(
  fetchImpl: typeof fetch = fetch,
): Promise<UpdateCheckResult> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let response: Response;
    try {
      response = await fetchImpl(RELEASES_API_URL, {
        headers: { Accept: "application/vnd.github+json" },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 404) {
      return {
        status: "up-to-date",
        currentVersion: APP_VERSION,
        latestVersion: APP_VERSION,
        message: `You are on dbtinker ${APP_VERSION} (no newer release published yet).`,
      };
    }

    if (!response.ok) {
      return {
        status: "unavailable",
        currentVersion: APP_VERSION,
        message: `Could not check for updates (HTTP ${response.status}).`,
      };
    }

    const payload = (await response.json()) as {
      tag_name?: string;
      html_url?: string;
    };
    const latest = payload.tag_name?.replace(/^v/i, "").trim();
    if (!latest) {
      return {
        status: "unavailable",
        currentVersion: APP_VERSION,
        message: "Latest release version could not be read.",
      };
    }

    if (compareSemver(APP_VERSION, latest) < 0) {
      return {
        status: "update-available",
        currentVersion: APP_VERSION,
        latestVersion: latest,
        releaseUrl: payload.html_url,
        message: `dbtinker ${latest} is available (current: ${APP_VERSION}).`,
      };
    }

    return {
      status: "up-to-date",
      currentVersion: APP_VERSION,
      latestVersion: latest,
      releaseUrl: payload.html_url,
      message: `dbtinker ${APP_VERSION} is up to date.`,
    };
  } catch {
    return {
      status: "unavailable",
      currentVersion: APP_VERSION,
      message: "Could not reach GitHub Releases. Check your internet connection.",
    };
  }
}

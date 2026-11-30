const DEFAULT_CLOUD_API_ORIGIN =
  'https://ais-pre-qfebbx4373mpl6gv6xf3bh-147569699588.asia-southeast1.run.app';
const CUSTOM_SERVER_ORIGIN_KEY = 'zara_custom_server_origin_v1';

let fetchBridgeInstalled = false;

export interface BackendConnectionDiagnostic {
  ok: boolean;
  statusCode: number;
  state: 'connected' | 'proxy_auth_required' | 'server_error' | 'network_error';
  origin: string;
  isNativeApk: boolean;
  message: string;
}

export function isBundledNativeAndroidApp(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.location.hostname === 'appassets.androidplatform.net') return true;
  try {
    return Boolean((window as any).ZaraAndroidBridge?.isBundledNativeApp?.());
  } catch {
    return false;
  }
}

export function getNativeServerOrigin(): string {
  if (typeof window === 'undefined') return DEFAULT_CLOUD_API_ORIGIN;
  try {
    const bridged = (window as any).ZaraAndroidBridge?.getServerUrl?.();
    if (typeof bridged === 'string' && /^https?:\/\//i.test(bridged.trim())) {
      return bridged.trim().replace(/\/+$/, '');
    }
  } catch {}
  try {
    const localSaved = localStorage.getItem(CUSTOM_SERVER_ORIGIN_KEY);
    if (typeof localSaved === 'string' && /^https:\/\//i.test(localSaved.trim())) {
      return localSaved.trim().replace(/\/+$/, '');
    }
  } catch {}
  return DEFAULT_CLOUD_API_ORIGIN;
}

export function resolveNativeApiUrl(url: string): string {
  if (!isBundledNativeAndroidApp()) return url;
  if (url.startsWith('/api/')) {
    return `${getNativeServerOrigin()}${url}`;
  }
  return url;
}

export function resolveNativeWsUrl(apiPath: string): string {
  const cleanPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  if (isBundledNativeAndroidApp()) {
    try {
      const target = new URL(getNativeServerOrigin());
      const wsProto = target.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${target.host}${cleanPath}`;
    } catch {}
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${cleanPath}`;
}

export function setNativeServerOrigin(url: string): { ok: boolean; origin: string; error?: string } {
  const trimmed = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/.*)?$/.test(trimmed)) {
    return {
      ok: false,
      origin: getNativeServerOrigin(),
      error: 'Please enter a valid https:// server URL.',
    };
  }
  let cleanOrigin = trimmed;
  try {
    cleanOrigin = new URL(trimmed).origin;
  } catch {
    return {
      ok: false,
      origin: getNativeServerOrigin(),
      error: 'Invalid URL format.',
    };
  }
  try {
    localStorage.setItem(CUSTOM_SERVER_ORIGIN_KEY, cleanOrigin);
  } catch {}
  try {
    (window as any).ZaraAndroidBridge?.setCustomServerUrl?.(cleanOrigin);
  } catch {}
  return { ok: true, origin: cleanOrigin };
}

export async function testBackendServerConnection(
  overrideOrigin?: string
): Promise<BackendConnectionDiagnostic> {
  const isNativeApk = isBundledNativeAndroidApp();
  const origin = overrideOrigin
    ? overrideOrigin.trim().replace(/\/+$/, '')
    : isNativeApk
    ? getNativeServerOrigin()
    : typeof window !== 'undefined'
    ? window.location.origin
    : DEFAULT_CLOUD_API_ORIGIN;

  const targetHealthUrl = isNativeApk || overrideOrigin ? `${origin}/api/health?_diag=${Date.now()}` : `/api/health?_diag=${Date.now()}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(targetHealthUrl, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'include',
      signal: controller.signal,
    });
    clearTimeout(timer);
    const cType = (res.headers.get('content-type') || '').toLowerCase();
    const resUrl = (res.url || '').toLowerCase();
    const hasZaraHeader = res.headers.get('x-zara-app') === 'ready';

    if (
      resUrl.includes('__cookie_check') ||
      resUrl.includes('accounts.google.com') ||
      (!hasZaraHeader && cType.includes('text/html'))
    ) {
      return {
        ok: false,
        statusCode: res.status,
        state: 'proxy_auth_required',
        origin,
        isNativeApk,
        message:
          'Cloud Run preview proxy blocked unauthenticated APK API access (Google login/cookie check). Direct Android Keystore ElevenLabs voice still works over internet.',
      };
    }

    if (res.ok && (hasZaraHeader || cType.includes('application/json'))) {
      return {
        ok: true,
        statusCode: res.status,
        state: 'connected',
        origin,
        isNativeApk,
        message: `Backend connected cleanly (${res.status}).`,
      };
    }

    return {
      ok: false,
      statusCode: res.status,
      state: 'server_error',
      origin,
      isNativeApk,
      message: `Backend responded with HTTP ${res.status}.`,
    };
  } catch (err: any) {
    clearTimeout(timer);
    return {
      ok: false,
      statusCode: 0,
      state: 'network_error',
      origin,
      isNativeApk,
      message:
        err?.name === 'AbortError'
          ? 'Connection timed out reaching backend server.'
          : 'No internet connection or backend server unreachable.',
    };
  }
}

export function installNativeFetchBridge(): void {
  if (fetchBridgeInstalled || typeof window === 'undefined') return;
  if (!isBundledNativeAndroidApp()) return;
  fetchBridgeInstalled = true;

  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try {
      if (typeof input === 'string' && input.startsWith('/api/')) {
        return originalFetch(resolveNativeApiUrl(input), init);
      }
      if (input instanceof URL && input.origin === window.location.origin && input.pathname.startsWith('/api/')) {
        const rewritten = `${getNativeServerOrigin()}${input.pathname}${input.search}`;
        return originalFetch(rewritten, init);
      }
      if (typeof Request !== 'undefined' && input instanceof Request) {
        const parsed = new URL(input.url, window.location.origin);
        if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/')) {
          const rewritten = `${getNativeServerOrigin()}${parsed.pathname}${parsed.search}`;
          return originalFetch(new Request(rewritten, input), init);
        }
      }
    } catch {
      // Fall through to originalFetch on unexpected URL shapes
    }
    return originalFetch(input as any, init);
  };
}

import { execFileSync } from 'node:child_process';
import type { Agent, ProxyAgent } from 'undici';

function macProxy(): string | undefined {
  if (process.platform !== 'darwin') return;
  try {
    const settings = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 1000 });
    if (!/HTTPSEnable : 1\b/.test(settings)) return;
    const host = settings.match(/HTTPSProxy : (127\.0\.0\.1|localhost)\s/)?.[1];
    const port = settings.match(/HTTPSPort : (\d+)/)?.[1];
    if (host && port) return `http://${host}:${port}`;
  } catch { /* No system proxy available. */ }
}

function configuredProxy(): string | undefined {
  const env = process.env;
  const bypass = (env.no_proxy || env.NO_PROXY || '').toLowerCase().split(/[\s,]+/);
  if (bypass.some(entry => {
    const host = entry.replace(/:443$/, '').replace(/^\*?\./, '');
    return host === '*' || (host && '.api.openai.com'.endsWith(`.${host}`));
  })) return;
  return env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || macProxy();
}

const connectErrors = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ConnectionRefused', 'FailedToOpenSocket']);

/** One route preference per CLI process. Never retry a response or an ambiguous POST. */
export function createProviderFetch(proxyFor = configuredProxy) {
  let preferProxy = false;
  let direct: Agent | undefined;
  let tunnel: ProxyAgent | undefined;
  let tunnelUrl: string | undefined;

  return async function request(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const req = input instanceof Request ? input : undefined;
    if (new URL(req?.url ?? String(input)).origin !== 'https://api.openai.com') {
      return globalThis.fetch(input, init);
    }
    const signal = init?.signal ?? req?.signal;
    const read = /^(GET|HEAD)$/i.test(init?.method ?? req?.method ?? 'GET');
    const send = async (proxy?: string) => {
      signal?.throwIfAborted();
      if (process.versions.bun) {
        const options = { ...init, proxy: proxy ?? '' };
        if (read && !proxy) {
          const timeout = AbortSignal.timeout(2000);
          options.signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        }
        return globalThis.fetch(input, options);
      }
      const { Agent, ProxyAgent } = await import('undici');
      // Limit TCP/TLS setup only, not generation time or the response stream.
      direct ??= new Agent({ connect: { timeout: 2000 } });
      if (proxy && proxy !== tunnelUrl) {
        const next = new ProxyAgent({ uri: proxy, connect: { timeout: 2000 } });
        void tunnel?.close();
        tunnel = next;
        tunnelUrl = proxy;
      }
      const options = { ...init, dispatcher: proxy ? tunnel : direct };
      return globalThis.fetch(input, options);
    };
    const first = preferProxy ? proxyFor() : undefined;
    try {
      const response = await send(first);
      preferProxy = !!first;
      return response;
    } catch (error) {
      const e = error as { cause?: { code?: string }; code?: string; name?: string };
      const code = e.cause?.code ?? e.code ?? '';
      const safe = connectErrors.has(code) || (read && (e.name === 'TimeoutError' ||
        ['ECONNRESET', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'ConnectionClosed'].includes(code)));
      if (!safe || signal?.aborted || req?.bodyUsed || init?.body instanceof ReadableStream) throw error;
      const second = first ? undefined : proxyFor();
      if (!first && !second) throw error;
      preferProxy = false;
      const response = await send(second);
      preferProxy = !!second;
      return response;
    }
  };
}

export const providerFetch = createProviderFetch();

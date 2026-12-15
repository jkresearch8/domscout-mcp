/** HTTP client for the domscout API, independent of the MCP transport. */

export const DEFAULT_BASE_URL = 'https://api.domscout.io';

/** Long enough for a synchronous capture (24s budget) plus transfer. */
export const REQUEST_TIMEOUT_MS = 45_000;

export class DomscoutError extends Error {
  constructor(message, { status = null, code = null, requestId = null, suggestions = [], retriable = false } = {}) {
    super(message);
    this.name = 'DomscoutError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.suggestions = suggestions;
    this.retriable = retriable;
  }
}

// Explicit refusal codes take precedence over budget headers. Missing headers
// cannot establish an exhausted balance: gateway throttles omit them entirely.
const RETRIABLE_429_CODES = new Set(['RATE_LIMIT_EXCEEDED']);
const TERMINAL_429_CODES = new Set(['QUOTA_EXCEEDED', 'OVERAGE_CEILING_REACHED', 'FEEDBACK_LIMIT_REACHED']);

function classify(status, headers, code = null) {
  if (status === 429) {
    if (RETRIABLE_429_CODES.has(code)) return true;
    if (TERMINAL_429_CODES.has(code)) return false;
    const credits = headerNumber(headers, 'x-domscout-credits-remaining');
    const quota = headerNumber(headers, 'x-domscout-quota-remaining');
    if (credits === null || quota === null) return true;
    return !(credits <= 0 && quota <= 0);
  }
  return status >= 500 && status !== 501;
}

/** Reject malformed, non-HTTP and credential-bearing target URLs locally.
 * Public reachability is checked by the API against the address it actually dials.
 */
export function assertTargetUrlIsDialable(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new DomscoutError(
      `Not a URL: ${JSON.stringify(url)}. Pass an absolute URL including the scheme, such as https://example.com/page.`,
      { status: 400, code: 'URL_INVALID', retriable: false },
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DomscoutError(
      `These tools dial http and https only, not ${parsed.protocol.replace(/:$/, "")}.`,
      { status: 400, code: 'URL_SCHEME_NOT_ALLOWED', retriable: false },
    );
  }
  if (parsed.username || parsed.password) {
    throw new DomscoutError(
      'Credentials in the URL are not supported: these tools capture as an anonymous visitor. '
        + 'Use the REST API directly if the page needs authentication.',
      { status: 400, code: 'URL_INVALID', retriable: false },
    );
  }
}
/**
 * `headers`, when given, replaces the API key: a caller that authenticates
 * another way, such as a hosted server acting for a signed-in user, passes the
 * headers it sends instead.
 *
 * @param {{ apiKey?: string, headers?: Record<string, string> | null, baseUrl?: string, fetchImpl?: typeof fetch }} [options]
 */
export function createClient({
  apiKey = process.env.DOMSCOUT_API_KEY,
  headers = null,
  baseUrl = process.env.DOMSCOUT_BASE_URL || DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!apiKey && !headers) {
    throw new Error(
      'DOMSCOUT_API_KEY is not set. Create a key at https://www.domscout.io/dashboard/api-keys '
      + 'and pass it in the MCP server\'s env block.',
    );
  }

  const root = String(baseUrl).replace(/\/+$/, '');
  assertKeyStaysEncrypted(root);
  warnIfStageSuffix(root);

  async function request(method, routePath, body) {
    // Every URL-bearing tool reaches the API through here, so this is the one
    // place the check belongs rather than six. Crawl names its target `seedUrl`.
    if (body && typeof body.url === 'string') assertTargetUrlIsDialable(body.url);
    if (body && typeof body.seedUrl === 'string') assertTargetUrlIsDialable(body.seedUrl);

    let response;
    try {
      response = await fetchImpl(`${root}${routePath}`, {
        method,
        // `manual`, because fetch's default follows a redirect to ANY origin and
        // keeps the custom `x-api-key` header on the way — so a redirecting proxy
        // or gateway would hand the key to another host, over http if it chose.
        // The API itself never redirects; a 3xx is refused below.
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          ...(headers || { 'x-api-key': apiKey }),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (transportError) {
      throw new DomscoutError(`Could not reach the domscout API: ${transportError.message}`, { retriable: true });
    }

    if (response.status >= 300 && response.status < 400) {
      throw new DomscoutError(
        `The domscout API at ${root} answered ${response.status} with a redirect, which this client does not `
        + 'follow because following it would send DOMSCOUT_API_KEY to wherever it points. Check DOMSCOUT_BASE_URL.',
        { status: response.status, retriable: false },
      );
    }

    // Body reads can time out or reset after headers arrive; preserve the retry verdict.
    let text;
    try {
      text = await response.text();
    } catch (bodyError) {
      throw new DomscoutError(
        `Could not read the domscout API response: ${bodyError.message}`,
        { retriable: true, status: response.status, requestId: response.headers.get('x-request-id') ?? null },
      );
    }
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }

    // Budget facts ride along on every result, success or failure, so a tool
    // can tell the model what a call cost without a second round trip.
    const usage = {
      creditCost: headerNumber(response.headers, 'x-domscout-credits-cost'),
      creditsRemaining: headerNumber(response.headers, 'x-domscout-credits-remaining'),
      quotaRemaining: headerNumber(response.headers, 'x-domscout-quota-remaining'),
      requestId: response.headers.get('x-request-id') ?? null,
    };

    if (!response.ok) {
      throw new DomscoutError(payload?.error || `domscout returned ${response.status}`, {
        status: response.status,
        code: payload?.code || null,
        requestId: payload?.requestId || usage.requestId,
        suggestions: Array.isArray(payload?.suggestions) ? payload.suggestions : [],
        retriable: classify(response.status, response.headers, payload?.code || null),
      });
    }

    return { data: payload, usage, status: response.status };
  }

  return {
    baseUrl: root,
    capture: (body) => request('POST', '/screenshot', body),
    // The content endpoint. Same engine as /screenshot, but it answers with a
    // document instead of a base64 image — which is the difference between a
    // few KB of Markdown and several hundred KB of pixels crossing the MCP
    // transport into a model's context for a page it only wanted to read.
    scrape: (body) => request('POST', '/scrape', body),
    credits: () => request('GET', '/credits'),
    feedback: (body) => request('POST', '/feedback', body),
    job: (jobId) => request('GET', `/job/${encodeURIComponent(jobId)}`),
    cancelJob: (jobId) => request('DELETE', `/job/${encodeURIComponent(jobId)}`),
    crawl: (body) => request('POST', '/crawl', body),
    map: (body) => request('POST', '/map', body),
    extractAi: (body) => request('POST', '/extract', body),
    crawlStatus: (jobId) => request('GET', `/crawl/${encodeURIComponent(jobId)}`),
    batch: (body) => request('POST', '/batch', body),
    batchStatus: (jobId) => request('GET', `/batch/${encodeURIComponent(jobId)}`),
    request,
  };
}

/** The website, which serves the keyless demo and the sign-up page; the API host serves neither. */
export const DEFAULT_SITE_URL = 'https://www.domscout.io';

export const KEY_REQUIRED_MESSAGE = 'DOMSCOUT_API_KEY is not set. Create a free key at '
  + 'https://www.domscout.io/dashboard/api-keys and pass it in the MCP server\'s env block.';

/** Fields each keyless call may send; everything else needs a key. */
const DEMO_FIELDS = {
  capture: new Set(['url', 'format', 'quality', 'width', 'height', 'responseType']),
  scrape: new Set(['url', 'renderJs']),
};

/**
 * Keyless mode: Markdown, screenshots and the budget run on the website's
 * anonymous demo, so a client installed from a directory works before its
 * user has an account. The demo allows a few calls an hour per network and a
 * short list of fields; anything outside that is refused here with the
 * key-required message rather than sent.
 */
export function createDemoClient({ siteUrl = DEFAULT_SITE_URL, fetchImpl = globalThis.fetch } = {}) {
  const site = String(siteUrl).replace(/\/+$/, '');
  const endpoint = `${site}/api/playground/demo`;
  const signUpUrl = `${site}/sign-up`;

  const keyRequired = (what) => {
    throw new DomscoutError(`${what} needs an API key. ${KEY_REQUIRED_MESSAGE}`, {
      status: 403, code: 'API_KEY_REQUIRED', retriable: false,
    });
  };

  async function call(method, body) {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: body ? { 'Content-Type': 'application/json' } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (transportError) {
      throw new DomscoutError(`Could not reach the domscout demo: ${transportError.message}`, { retriable: true });
    }
    let payload = null;
    try { payload = JSON.parse(await response.text()); } catch { payload = null; }
    if (response.status === 429) {
      throw new DomscoutError(
        `The keyless demo allows a few calls an hour from each network, and they are used up. ${KEY_REQUIRED_MESSAGE}`,
        { status: 429, code: 'DEMO_LIMIT_REACHED', retriable: false },
      );
    }
    if (!response.ok || !payload) {
      throw new DomscoutError(payload?.error || `the domscout demo returned ${response.status}`, {
        status: response.status, code: payload?.code || null, retriable: response.status >= 500,
      });
    }
    return payload;
  }

  /** No credit headers on this path; the demo budget is reported instead. */
  function demoUsage(payload) {
    return {
      creditCost: null,
      creditsRemaining: null,
      quotaRemaining: null,
      requestId: null,
      demo: {
        remaining: payload?.remaining ?? null,
        limit: payload?.limit ?? null,
        freeMonthlyCredits: payload?.freeMonthlyCredits ?? null,
        signUpUrl,
      },
    };
  }

  function refuseUnsupported(kind, body) {
    const extra = Object.keys(body).filter((key) => body[key] !== undefined && !DEMO_FIELDS[kind].has(key));
    if (extra.length > 0) keyRequired(extra.join(', '));
    if (body.format === 'pdf') keyRequired('PDF output');
  }

  const unavailable = async () => keyRequired('This tool');

  return {
    keyless: true,
    baseUrl: endpoint,
    async capture(body) {
      assertTargetUrlIsDialable(body.url);
      refuseUnsupported('capture', body);
      const { responseType: _json, ...rest } = body;
      const payload = await call('POST', { ...rest, extractMarkdown: false });
      return { data: payload, usage: demoUsage(payload), status: 200 };
    },
    async scrape(body) {
      assertTargetUrlIsDialable(body.url);
      refuseUnsupported('scrape', body);
      if (body.renderJs === false) {
        // The no-browser path already answers in the /scrape document shape.
        const payload = await call('POST', { url: body.url, renderJs: false });
        return { data: payload, usage: demoUsage(payload), status: 200 };
      }
      // A browser run answers in the /screenshot shape. The image is dropped,
      // so ask for the smallest one the demo allows.
      const payload = await call('POST', { url: body.url, extractMarkdown: true, format: 'webp', quality: 10 });
      const meta = payload.markdownMeta || {};
      return {
        data: { url: meta.finalUrl || body.url, title: meta.title ?? null, markdown: payload.markdown ?? '', links: payload.links, metadata: meta },
        usage: demoUsage(payload),
        status: 200,
      };
    },
    async credits() {
      const payload = await call('GET');
      return {
        data: {
          mode: 'keyless demo',
          available: payload.available,
          remainingThisHour: payload.remaining,
          limitPerHour: payload.limit,
          tools: ['domscout_extract_markdown', 'domscout_capture_screenshot (viewport PNG, JPEG or WebP)'],
          freeAccountCreditsPerMonth: payload.freeMonthlyCredits ?? null,
          signUpUrl,
        },
        usage: demoUsage(payload),
        status: 200,
      };
    },
    feedback: unavailable,
    job: unavailable,
    cancelJob: unavailable,
    crawl: unavailable,
    map: unavailable,
    extractAi: unavailable,
    crawlStatus: unavailable,
    batch: unavailable,
    batchStatus: unavailable,
    request: unavailable,
  };
}

// Outside loopback, API keys must travel over HTTPS.
function assertKeyStaysEncrypted(root) {
  let url;
  try {
    url = new URL(root);
  } catch {
    throw new Error(`DOMSCOUT_BASE_URL is not a valid URL: "${root}".`);
  }
  if (url.protocol === 'https:') return;
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  if (url.protocol === 'http:' && loopback) return;
  throw new Error(
    `DOMSCOUT_BASE_URL is "${root}", which would send DOMSCOUT_API_KEY over an unencrypted `
    + `connection to ${host || 'that host'}. Use https://, or a loopback address for local `
    + 'development. Refusing rather than leaking the key.',
  );
}

// Custom-domain stage suffixes can produce a gateway 403 before authentication.
// Warn without rewriting an intentionally configured deployment URL.
function warnIfStageSuffix(root) {
  let url;
  try { url = new URL(root); } catch { return; }
  if (url.hostname.endsWith('.amazonaws.com')) return;
  const match = url.pathname.match(/\/(prod|staging|dev)$/);
  if (!match) return;
  console.error(
    `[domscout] DOMSCOUT_BASE_URL is "${root}", which ends in the API Gateway stage segment `
    + `"/${match[1]}". ${url.hostname} is a custom domain whose base path is already mapped onto `
    + 'that stage, so every request will get a 403 from API Gateway before authentication. '
    + `Use "${url.origin}${url.pathname.slice(0, match.index)}" unless you have deliberately `
    + `mapped a base path named "${match[1]}".`,
  );
}

/**
 * One header as a number, or null when it was not sent.
 *
 * The null check is the whole point. `Number(null)` and `Number('')` are both
 * 0, so a header the API omitted — which it does whenever the value is not
 * finite, and which API Gateway does for every request that never reaches the
 * Lambda — would otherwise be indistinguishable from a real balance of zero.
 * The caller renders `?` for null and "0 credits remaining" for 0.
 */
function headerNumber(headers, name) {
  // `undefined` as well as `null`: the test doubles use a Map, whose `.get`
  // misses with undefined, while a real Headers object misses with null.
  const raw = headers.get(name);
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

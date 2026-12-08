/**
 * Hardening tests for QuickbooksClient (CBCC fork), from an adversarial review
 * of the production-auth change:
 *
 *  C1  A host-spawned stdio server (Hermes, Claude Code) must never start the
 *      interactive browser login in production. With no stored token (or no
 *      realm ID) it fails fast with an actionable error instead of binding a
 *      port and wedging every later tool call. `npm run auth` opts in
 *      explicitly. The interactive flow itself is bounded by a watchdog that
 *      releases the port and the in-flight state.
 *  C3  OAuth diagnostics never go to stdout (the MCP JSON-RPC channel) and
 *      never contain the authorization code or state; the callback listener
 *      binds loopback, not every interface.
 *  C4  Production refuses a non-HTTPS / localhost / IP redirect up front, with
 *      an actionable message, instead of sending Intuit a doomed request.
 *  C5  A failed code exchange releases the port; HTTP 401 (invalid_client) is
 *      a credential error, not a dead token; a failed disk retry never
 *      replaces the live in-memory token; a hung token refresh times out as a
 *      transient error.
 */
import { jest } from '@jest/globals';

process.env.QUICKBOOKS_CLIENT_ID = 'test-client-id';
process.env.QUICKBOOKS_CLIENT_SECRET = 'test-client-secret';
process.env.QUICKBOOKS_REFRESH_TOKEN = 'seed';
process.env.QUICKBOOKS_REALM_ID = '12345';
process.env.QUICKBOOKS_ENVIRONMENT = 'sandbox';
process.env.QUICKBOOKS_REDIRECT_URI = 'http://localhost:8000/callback';
delete process.env.QUICKBOOKS_OAUTH_LISTEN_HOST;

jest.unstable_mockModule('dotenv', () => ({
  default: {
    config: jest.fn(),
    parse: (src: Buffer | string) => {
      const out: Record<string, string> = {};
      for (const line of String(src).split(/\r?\n/)) {
        const m = line.match(/^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)$/);
        if (m) out[m[1]] = (m[2] ?? '').trim();
      }
      return out;
    },
  },
}));

type MockOAuth = { cfg: Record<string, unknown>; authorizeUri: jest.Mock; createToken: jest.Mock };
const oauthInstances: MockOAuth[] = [];
const refreshDispatch = jest.fn<(token: string) => Promise<unknown>>();
const createTokenDispatch = jest.fn<(url: string) => Promise<unknown>>();
const openMock = jest.fn(async () => undefined);

jest.unstable_mockModule('intuit-oauth', () => {
  class MockOAuthClient {
    static scopes = { Accounting: 'com.intuit.quickbooks.accounting' };
    cfg: Record<string, unknown>;
    refreshUsingToken = jest.fn((token: string) => refreshDispatch(token));
    createToken = jest.fn((url: string) => createTokenDispatch(url));
    authorizeUri = jest.fn(() => 'https://appcenter.intuit.com/connect/oauth2?mock');
    constructor(cfg: Record<string, unknown>) {
      this.cfg = cfg;
      oauthInstances.push(this as unknown as MockOAuth);
    }
  }
  return { default: MockOAuthClient };
});

jest.unstable_mockModule('node-quickbooks', () => ({
  default: class MockQuickBooks {
    constructor(..._args: unknown[]) {}
  },
}));

jest.unstable_mockModule('open', () => ({ default: openMock }));

type Handler = (req: { url?: string; method?: string }, res: { writeHead: jest.Mock; end: jest.Mock }) => Promise<void>;
let callbackHandler: Handler | undefined;
let serversCreated = 0;
const fakeServer = {
  listen: jest.fn((_port: unknown, _host: unknown, cb?: () => void) => {
    if (cb) cb();
    return fakeServer;
  }),
  close: jest.fn(),
  on: jest.fn(),
  address: jest.fn(() => ({ address: '127.0.0.1', port: 8000, family: 'IPv4' })),
};
jest.unstable_mockModule('http', () => ({
  default: {
    createServer: jest.fn((handler: Handler) => {
      callbackHandler = handler;
      serversCreated++;
      return fakeServer;
    }),
  },
}));

const fsReadFileSync = jest.fn<(...args: unknown[]) => string>();
jest.unstable_mockModule('fs', () => ({
  default: {
    readFileSync: fsReadFileSync,
    existsSync: jest.fn(() => false),
    writeFileSync: jest.fn(),
    renameSync: jest.fn(),
    unlinkSync: jest.fn(),
    lstatSync: jest.fn(() => ({ isSymbolicLink: () => false })),
  },
}));

const { QuickbooksClient } = await import('../../../src/clients/quickbooks-client');

const PROD_REDIRECT = 'https://qbo-auth.example.com/callback';
type Overrides = Partial<{
  environment: string;
  refreshToken: string | undefined;
  realmId: string | undefined;
  redirectUri: string;
}>;
function makeClient(o: Overrides = {}) {
  return new QuickbooksClient({
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    refreshToken: 'refreshToken' in o ? o.refreshToken : 'mem-token',
    realmId: 'realmId' in o ? o.realmId : '12345',
    environment: o.environment ?? 'production',
    redirectUri: o.redirectUri ?? PROD_REDIRECT,
  });
}
const tokenOf = (c: unknown) => (c as { refreshToken?: string }).refreshToken;
const envWithToken = (t: string) => `QUICKBOOKS_REFRESH_TOKEN=${t}\nQUICKBOOKS_REALM_ID=12345\n`;
const httpError = (code: number, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(`Request failed with status code ${code}`), {
    error: `Request failed with status code ${code}`,
    error_description: '',
    authResponse: { response: '', status: () => undefined },
    ...extra,
  });

async function settleWithin<T>(p: Promise<T>, ms = 500): Promise<string> {
  return Promise.race([
    p.then(() => 'resolved', (e: Error) => `threw: ${e.message}`),
    new Promise<string>((r) => setTimeout(() => r('still-pending'), ms)),
  ]);
}
async function untilFlowStarted(timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!callbackHandler) {
    if (Date.now() - start > timeoutMs) throw new Error('flow never started');
    await new Promise((r) => setImmediate(r));
  }
}

const originalFlowTimeout = QuickbooksClient.OAUTH_FLOW_TIMEOUT_MS;
const originalRefreshTimeout = QuickbooksClient.REFRESH_TIMEOUT_MS;

beforeEach(() => {
  refreshDispatch.mockReset();
  createTokenDispatch.mockReset();
  fsReadFileSync.mockReset();
  fsReadFileSync.mockImplementation(() => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });
  openMock.mockClear();
  fakeServer.listen.mockClear();
  fakeServer.close.mockClear();
  fakeServer.on.mockClear();
  callbackHandler = undefined;
  serversCreated = 0;
  QuickbooksClient.OAUTH_FLOW_TIMEOUT_MS = originalFlowTimeout;
  QuickbooksClient.REFRESH_TIMEOUT_MS = originalRefreshTimeout;
});

describe('C1: a spawned production server never starts the browser login', () => {
  it('fails fast with an actionable error when no refresh token is stored', async () => {
    const client = makeClient({ refreshToken: undefined });
    const outcome = await settleWithin(client.authenticate());
    expect(outcome).toMatch(/^threw: .*not connected/i);
    expect(outcome).toMatch(/npm run auth/);
    expect(outcome).toMatch(/QUICKBOOKS_REFRESH_TOKEN/);
    expect(serversCreated).toBe(0);
    expect(openMock).not.toHaveBeenCalled();
  });

  it('fails fast (does not park) when the token exists but QUICKBOOKS_REALM_ID is missing', async () => {
    const client = makeClient({ realmId: undefined });
    const outcome = await settleWithin(client.authenticate());
    expect(outcome).toMatch(/^threw: .*QUICKBOOKS_REALM_ID/);
    expect(serversCreated).toBe(0);
  });

  it('does not wedge later calls: a second authenticate() fails fast too', async () => {
    const client = makeClient({ refreshToken: undefined });
    await settleWithin(client.authenticate());
    expect(await settleWithin(client.authenticate())).toMatch(/^threw: .*not connected/i);
  });

  it('starts the flow in production only after enableInteractiveAuth() (the `npm run auth` path)', async () => {
    const client = makeClient({ refreshToken: undefined });
    client.enableInteractiveAuth();
    void client.authenticate().catch(() => {});
    await untilFlowStarted();
    expect(serversCreated).toBe(1);
    const flow = oauthInstances[oauthInstances.length - 1];
    expect(flow.cfg.redirectUri).toBe(PROD_REDIRECT);
  });

  it('keeps upstream behaviour in sandbox: interactive by default', async () => {
    const client = makeClient({ environment: 'sandbox', refreshToken: undefined, redirectUri: 'http://localhost:8000/callback' });
    void client.authenticate().catch(() => {});
    await untilFlowStarted();
    expect(serversCreated).toBe(1);
  });

  it('bounds the interactive flow: times out, releases the port, and a retry can start a new flow', async () => {
    QuickbooksClient.OAUTH_FLOW_TIMEOUT_MS = 50;
    const client = makeClient({ environment: 'sandbox', refreshToken: undefined, redirectUri: 'http://localhost:8000/callback' });
    const outcome = await settleWithin(client.authenticate(), 1000);
    expect(outcome).toMatch(/^threw: .*Timed out .*OAuth callback/);
    expect(fakeServer.close).toHaveBeenCalled();

    callbackHandler = undefined;
    void client.authenticate().catch(() => {});
    await untilFlowStarted();
    expect(serversCreated).toBe(2);
  });
});

describe('C3: OAuth diagnostics stay off stdout and never carry the code', () => {
  it('logs nothing to stdout and never prints the authorization code or state', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      refreshDispatch.mockResolvedValue({ token: { access_token: 'a', expires_in: 3600 } });
      createTokenDispatch.mockResolvedValue({ token: { refresh_token: 'new-rt', realmId: '12345' } });
      const client = makeClient({ environment: 'sandbox', refreshToken: undefined, redirectUri: 'http://localhost:8000/callback' });
      const p = client.authenticate();
      await untilFlowStarted();
      const flow = oauthInstances[oauthInstances.length - 1];
      const { state } = flow.authorizeUri.mock.calls[0][0] as { state: string };
      const res = { writeHead: jest.fn(), end: jest.fn() };
      await callbackHandler!({ url: '/callback?code=WRONG-STATE-CODE&state=forged-state-value', method: 'GET' }, res);
      await callbackHandler!({ url: `/callback?code=SECRET-AUTH-CODE&state=${state}`, method: 'GET' }, res);
      await p;

      expect(logSpy).not.toHaveBeenCalled();
      const stderr = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
      expect(stderr).not.toContain('SECRET-AUTH-CODE');
      expect(stderr).not.toContain('WRONG-STATE-CODE');
      expect(stderr).not.toContain('forged-state-value');
      expect(stderr).toContain('/callback'); // path is still logged for diagnosis
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('binds the callback listener to loopback, not every interface', async () => {
    const client = makeClient({ environment: 'sandbox', refreshToken: undefined, redirectUri: 'http://localhost:8000/callback' });
    void client.authenticate().catch(() => {});
    await untilFlowStarted();
    expect(fakeServer.listen.mock.calls[0][0]).toBe(8000);
    expect(fakeServer.listen.mock.calls[0][1]).toBe('127.0.0.1');
  });

  it('allows the listen host to be overridden explicitly (containers)', async () => {
    process.env.QUICKBOOKS_OAUTH_LISTEN_HOST = '0.0.0.0';
    try {
      const client = makeClient({ environment: 'sandbox', refreshToken: undefined, redirectUri: 'http://localhost:8000/callback' });
      void client.authenticate().catch(() => {});
      await untilFlowStarted();
      expect(fakeServer.listen.mock.calls[0][1]).toBe('0.0.0.0');
    } finally {
      delete process.env.QUICKBOOKS_OAUTH_LISTEN_HOST;
    }
  });
});

describe('C4: production refuses an unusable redirect before binding', () => {
  it.each([
    ['http://localhost:8000/callback'],
    ['https://localhost/callback'],
    ['https://127.0.0.1/callback'],
    ['https://192.168.1.5/callback'],
    ['https://[::1]/callback'],
    ['http://qbo.example.com/callback'],
    ['not a url'],
  ])('rejects %p with an actionable message', async (redirectUri) => {
    const client = makeClient({ refreshToken: undefined, redirectUri });
    client.enableInteractiveAuth();
    const outcome = await settleWithin(client.authenticate());
    expect(outcome).toMatch(/^threw: .*public HTTPS/);
    expect(outcome).toMatch(/QUICKBOOKS_REDIRECT_URI/);
    expect(serversCreated).toBe(0);
  });

  it('accepts a public HTTPS hostname in production', async () => {
    const client = makeClient({ refreshToken: undefined, redirectUri: 'https://docs.example.org/qbo/callback' });
    client.enableInteractiveAuth();
    void client.authenticate().catch(() => {});
    await untilFlowStarted();
    expect(serversCreated).toBe(1);
  });
});

describe('C5: error handling', () => {
  it('releases the port when the code exchange fails', async () => {
    createTokenDispatch.mockRejectedValue(new Error('exchange failed'));
    const client = makeClient({ environment: 'sandbox', refreshToken: undefined, redirectUri: 'http://localhost:8000/callback' });
    const p = client.authenticate();
    await untilFlowStarted();
    const flow = oauthInstances[oauthInstances.length - 1];
    const { state } = flow.authorizeUri.mock.calls[0][0] as { state: string };
    await callbackHandler!({ url: `/callback?code=c&state=${state}`, method: 'GET' }, { writeHead: jest.fn(), end: jest.fn() });
    await expect(p).rejects.toThrow(/exchange failed/);
    expect(fakeServer.close).toHaveBeenCalled();
  });

  it.each(['production', 'sandbox'])('treats HTTP 401 as invalid client credentials, not a dead token (%s)', async (environment) => {
    fsReadFileSync.mockReturnValue(envWithToken('live-token'));
    refreshDispatch.mockRejectedValue(httpError(401));
    const client = makeClient({ environment, refreshToken: 'live-token', redirectUri: 'http://localhost:8000/callback' });
    const outcome = await settleWithin(client.authenticate());
    expect(outcome).toMatch(/^threw: .*client credentials/);
    expect(outcome).toMatch(/QUICKBOOKS_CLIENT_SECRET/);
    expect(outcome).not.toMatch(/Re-authorize this company/);
    expect(serversCreated).toBe(0);           // no browser flow, even in sandbox
    expect(tokenOf(client)).toBe('live-token'); // the refresh token is kept
  });

  it('treats an explicit invalid_client error as a credential error', async () => {
    refreshDispatch.mockRejectedValue(httpError(400, { error: 'invalid_client' }));
    const client = makeClient({ refreshToken: 'live-token' });
    expect(await settleWithin(client.authenticate())).toMatch(/client credentials/);
  });

  it('never replaces the in-memory token with the disk value when the disk retry fails', async () => {
    fsReadFileSync.mockReturnValue(envWithToken('stale-disk-token'));
    refreshDispatch
      .mockRejectedValueOnce(httpError(400)) // in-memory token rejected
      .mockRejectedValueOnce(httpError(503)); // retry with disk token: transient failure
    const client = makeClient({ refreshToken: 'mem-token' });
    await settleWithin(client.authenticate());
    expect(refreshDispatch).toHaveBeenNthCalledWith(2, 'stale-disk-token');
    expect(tokenOf(client)).toBe('mem-token');
  });

  it('adopts the disk token only after the retry succeeds', async () => {
    fsReadFileSync.mockReturnValue(envWithToken('sibling-rotated'));
    refreshDispatch
      .mockRejectedValueOnce(httpError(400))
      .mockResolvedValueOnce({ token: { access_token: 'a', expires_in: 3600 } });
    const client = makeClient({ refreshToken: 'mem-token' });
    await expect(client.authenticate()).resolves.toBeDefined();
    expect(tokenOf(client)).toBe('sibling-rotated');
  });

  it('times out a hung token refresh as a transient (retryable) error and keeps the token', async () => {
    QuickbooksClient.REFRESH_TIMEOUT_MS = 50;
    refreshDispatch.mockImplementation(() => new Promise(() => {})); // never settles
    const client = makeClient({ refreshToken: 'good-token' });
    const outcome = await settleWithin(client.authenticate(), 1000);
    expect(outcome).toMatch(/^threw: .*timed out/i);
    expect(outcome).not.toMatch(/Re-authorize this company/);
    expect(tokenOf(client)).toBe('good-token');
  });
});

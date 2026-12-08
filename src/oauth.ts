import { promises as fs } from 'fs';
import { dirname, isAbsolute, relative, resolve } from 'path';
import { randomBytes } from 'crypto';
import axios = require('axios');

export const OAUTH_TOKEN_URL = 'https://api.smartthings.com/oauth/token';
export const OAUTH_SCOPES = ['r:devices:*', 'x:devices:*', 'r:locations:*', 'sse'];

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  installedAppId?: string;
}

export function validateSmartThingsURL(value: string, eventStream = false): string {
  const url = new URL(value);
  const allowedHost = url.host === 'api.smartthings.com' ||
    (eventStream && url.host === 'spigot-regional.api.smartthings.com');
  if (url.protocol !== 'https:' || !allowedHost || url.username || url.password) {
    throw new Error('OAuth requests must use the official SmartThings HTTPS API');
  }
  return url.href;
}

export async function readCredentials(path: string): Promise<OAuthCredentials> {
  const withinPlugin = relative(resolve(__dirname, '..'), resolve(path));
  if (!isAbsolute(path) || !withinPlugin.startsWith('..')) {
    throw new Error('OAuthCredentialsFile must be an absolute path outside the plugin directory');
  }
  const stat = await fs.lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('OAuth credentials must be a private, owner-only regular file owned by the running user');
  }
  let value;
  try {
    value = JSON.parse(await fs.readFile(path, 'utf8'));
  } catch {
    throw new Error('Could not read the private OAuth credential JSON file');
  }
  if (!value || typeof value.clientId !== 'string' || !value.clientId ||
    typeof value.clientSecret !== 'string' || !value.clientSecret) {
    throw new Error('OAuth credentials are missing clientId or clientSecret');
  }
  return value;
}

export async function saveCredentials(path: string, value: unknown): Promise<void> {
  // Never create or copy credential files inside the public source tree.
  const temporary = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const file = await fs.open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(value) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(temporary, path);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

export async function exchangeOAuth(credentials: OAuthCredentials, fields: Record<string, string>): Promise<OAuthCredentials> {
  try {
    const response = await axios.default.post(OAUTH_TOKEN_URL,
      new URLSearchParams({ ...fields, client_id: credentials.clientId }).toString(), {
        auth: { username: credentials.clientId, password: credentials.clientSecret },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        timeout: 10000,
        maxRedirects: 0,
      });
    const value = response.data;
    if (typeof value.access_token !== 'string' || !value.access_token ||
      typeof value.refresh_token !== 'string' || !value.refresh_token ||
      !Number.isFinite(Number(value.expires_in)) || Number(value.expires_in) <= 120) {
      throw new Error('Invalid token response');
    }
    return { clientId: credentials.clientId, clientSecret: credentials.clientSecret,
      accessToken: value.access_token, refreshToken: value.refresh_token,
      expiresAt: Date.now() + Number(value.expires_in) * 1000,
      installedAppId: value.installed_app_id || credentials.installedAppId };
  } catch {
    // Axios errors contain credentials and authorization codes. Never propagate them to Homebridge logs.
    throw new Error('SmartThings token exchange failed. Check the plan and account link, then reconnect if needed');
  }
}

/** One credential file belongs to one Homebridge platform. Never share its rotating tokens with another process. */
export class OAuthTokenManager {
  private credentials?: OAuthCredentials;
  private pending?: Promise<string>;
  private retryAfter = 0;
  private rejectedToken?: string;
  private stopped = false;
  private needsPersistence = false;
  private timer?: NodeJS.Timeout;
  private nextRefreshAt?: number;

  constructor(private readonly path: string,
    private readonly exchange = exchangeOAuth,
    private readonly now = Date.now) {}

  async accessToken(): Promise<string> {
    if (this.stopped) {
      throw new Error('SmartThings connection is stopped');
    }
    if (this.pending) {
      return this.pending;
    }
    this.pending = this.loadOrRefresh().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  reject(accessToken: string): void {
    if (this.credentials?.accessToken === accessToken) {
      this.rejectedToken = accessToken;
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async loadOrRefresh(): Promise<string> {
    if (this.retryAfter > this.now()) {
      throw new Error('SmartThings account renewal is paused. Reconnect the account if this persists');
    }
    try {
      this.credentials ??= await readCredentials(this.path);
      if (!this.credentials.accessToken || !this.credentials.refreshToken || !Number.isFinite(this.credentials.expiresAt)) {
        throw new Error('Link the SmartThings account with the OAuth setup helper first');
      }
      this.nextRefreshAt ??= this.now() + Math.max(0, this.credentials.expiresAt! - this.now()) * 0.75;
      if (this.credentials.expiresAt! <= this.now() + 120000 || this.now() >= this.nextRefreshAt ||
        this.rejectedToken === this.credentials.accessToken) {
        // Serialize refreshes and persist both single-use rotating tokens together before releasing waiting requests.
        this.credentials = await this.exchange(this.credentials,
          { grant_type: 'refresh_token', refresh_token: this.credentials.refreshToken });
        this.needsPersistence = true;
        this.rejectedToken = undefined;
        this.nextRefreshAt = this.now() + Math.max(0, this.credentials.expiresAt! - this.now()) * 0.75;
      }
      if (this.needsPersistence) {
        await saveCredentials(this.path, this.credentials);
        this.needsPersistence = false;
      }
      clearTimeout(this.timer);
      if (!this.stopped) {
        const delay = Math.max(1000, this.nextRefreshAt - this.now());
        this.timer = setTimeout(() => {
          void this.accessToken().catch(() => undefined);
        }, delay);
        this.timer.unref();
      }
      return this.credentials.accessToken!;
    } catch (error) {
      this.retryAfter = this.now() + 5 * 60 * 1000;
      if (!this.stopped) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          void this.accessToken().catch(() => undefined);
        }, 5 * 60 * 1000 + 1);
        this.timer.unref();
      }
      throw error;
    }
  }
}

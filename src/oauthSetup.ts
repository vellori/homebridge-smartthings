import { createServer } from 'http';
import { randomBytes, timingSafeEqual } from 'crypto';
import { spawn } from 'child_process';
import { readCredentials, saveCredentials, exchangeOAuth, OAUTH_SCOPES } from './oauth';

export const CALLBACK = 'http://localhost:8766/oauth/callback';

export function callbackAddress(value: string): URL {
  const url = new URL(value);
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '8766';
  const privateHTTPS = url.protocol === 'https:' && url.hostname.endsWith('.ts.net');
  if ((!local && !privateHTTPS) || url.pathname !== '/oauth/callback' || url.username || url.password || url.search || url.hash) {
    throw new Error('Use the local callback or a trusted private Tailscale HTTPS callback');
  }
  return url;
}

export function validCallback(url: URL, state: string): boolean {
  const states = url.searchParams.getAll('state');
  return url.pathname === '/oauth/callback' && states.length === 1 &&
    Buffer.byteLength(states[0]) === Buffer.byteLength(state) &&
    timingSafeEqual(Buffer.from(states[0]), Buffer.from(state));
}

/** Run on a trusted desktop before moving the private credential file to Homebridge. */
export async function linkAccount(path: string, openBrowser: (url: string) => void, redirect = CALLBACK): Promise<void> {
  const credentials = await readCredentials(path);
  const callback = callbackAddress(redirect);
  const state = randomBytes(32).toString('hex');
  const authorize = new URL('https://api.smartthings.com/oauth/authorize');
  authorize.search = new URLSearchParams({ client_id: credentials.clientId, scope: OAUTH_SCOPES.join(' '),
    response_type: 'code', redirect_uri: callback.href, state }).toString();
  await new Promise<void>((resolve, reject) => {
    let exchanging = false;
    const server = createServer(async (request, response) => {
      const reply = (status: number, message: string) => {
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': 'default-src \'none\'; script-src \'unsafe-inline\'' });
        response.end('<!doctype html><title>SmerdThings</title><script>history.replaceState(null,"","/complete")</script>' +
          '<h1>SmerdThings</h1><p>' + message + '</p>');
      };
      const url = new URL(request.url || '/', callback);
      if (request.method !== 'GET' || !['localhost:8766', '127.0.0.1:8766', callback.host].includes(request.headers.host || '') ||
        !validCallback(url, state)) {
        reply(400, 'Invalid callback. Please use the original sign-in page.');
        return;
      }
      if (exchanging) {
        reply(409, 'This sign-in is already being completed.');
        return;
      }
      const codes = url.searchParams.getAll('code');
      if (url.searchParams.has('error') || codes.length !== 1 || !codes[0]) {
        reply(400, 'Samsung sign-in was declined or did not return a code.');
        return;
      }
      exchanging = true;
      try {
        const updated = await exchangeOAuth(credentials,
          { grant_type: 'authorization_code', code: codes[0], redirect_uri: callback.href });
        await saveCredentials(path, updated);
        reply(200, 'Account connected. You can close this tab and return to setup.');
        clearTimeout(timer);
        server.close();
        resolve();
      } catch {
        reply(502, 'Account linking failed. Return to setup and start a new sign-in.');
        clearTimeout(timer);
        server.close();
        reject(new Error('SmartThings account linking failed'));
      }
    });
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('SmartThings sign-in timed out. Run setup again'));
    }, 10 * 60 * 1000);
    server.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    // Listen on IPv4 loopback only, never the LAN or a public address.
    server.listen(8766, '127.0.0.1', () => openBrowser(authorize.href));
  });
}

if (require.main === module) {
  const path = process.argv[2];
  if (!path) {
    process.stderr.write('Usage: node dist/oauthSetup.js /absolute/path/to/private-credentials.json\n');
    process.exitCode = 1;
  } else {
    void linkAccount(path, url => {
      const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
      const child = spawn(command, [url], { stdio: 'ignore' });
      child.on('error', () => process.stderr.write('Could not open a browser. Run setup on a desktop with a browser.\n'));
    }, process.argv[3]).then(() => process.stdout.write('SmartThings account connected. Private credentials saved.\n'))
      .catch(() => {
        process.stderr.write('Account linking failed. Check the private credential file and Samsung app setup.\n');
        process.exitCode = 1;
      });
  }
}

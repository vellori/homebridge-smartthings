import { Readable } from 'stream';
import type { AxiosInstance } from 'axios';
import type { Logger } from 'homebridge';
import { validateSmartThingsURL } from './oauth';
import { retryAfterMilliseconds, rateLimitResetMilliseconds } from './smartThingsClient';

export interface EventFrame { event: string; data: string }

/** Incremental SSE framing, including split UTF-8 (decoded by the stream), CRLF and multiline data. */
export class SSEParser {
  private buffer = '';
  private event = 'message';
  private data: string[] = [];
  private size = 0;

  constructor(private readonly deliver: (frame: EventFrame) => void) {}

  feed(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length + this.size > 256 * 1024) {
      throw new Error('SmartThings event exceeded the size limit');
    }
    while (this.buffer.length) {
      const match = /\r\n|\r|\n/.exec(this.buffer);
      if (!match || (match[0] === '\r' && match.index === this.buffer.length - 1)) {
        break;
      }
      const line = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      if (!line) {
        if (this.data.length) {
          this.deliver({ event: this.event, data: this.data.join('\n') });
        }
        this.event = 'message';
        this.data = [];
        this.size = 0;
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const key = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
        this.size += line.length;
        if (key === 'event') {
          this.event = value;
        } else if (key === 'data') {
          this.data.push(value);
        }
      }
    }
  }
}

export interface SmartThingsEvent {
  eventType: string;
  eventTime?: number;
  deviceEvent?: {
    eventId?: string;
    deviceId: string;
    componentId: string;
    capability: string;
    attribute: string;
    value: any;
    unit?: string;
  };
  deviceHealthEvent?: { deviceId: string; state?: string; status?: string };
}

export function subscriptionFilters(ids: string[], type: 'DEVICEIDS' | 'LOCATIONIDS' = 'DEVICEIDS') {
  if (ids.length > 100) {
    throw new Error('One SSE connection supports at most 100 filter IDs');
  }
  const filters: object[] = [];
  for (let index = 0; index < ids.length; index += 10) {
    filters.push({ type, value: ids.slice(index, index + 10),
      eventType: ['DEVICE_EVENT', 'DEVICE_HEALTH_EVENT'] });
  }
  return filters;
}

/** Outbound-only event connection. No public listener, relay service or legacy webhook token. */
export class SmartThingsEventStream {
  private stopped = false;
  private controller?: AbortController;
  private stream?: Readable;
  private subscriptionId?: string;
  private sleeper?: NodeJS.Timeout;
  private wake?: () => void;

  constructor(private readonly client: AxiosInstance, private readonly ids: string[], private readonly log: Logger,
    private readonly deliver: (event: SmartThingsEvent) => void,
    private readonly connection: (connected: boolean) => void,
    private readonly locationIds?: string[]) {}

  async start(): Promise<void> {
    let failures = 0;
    while (!this.stopped && this.ids.length) {
      let delay = 5000;
      try {
        await this.connect();
        failures = 0;
      } catch (error) {
        if (this.stopped) {
          break;
        }
        const status = (error as { response?: { status?: number } }).response?.status;
        if (status && status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status)) {
          this.log.error(`SmartThings event connection stopped (HTTP ${status}). Correct the account setup before restarting`);
          break;
        }
        failures++;
        const headers = (error as { response?: { headers?: Record<string, unknown> } }).response?.headers;
        const serverDelay = Math.max(retryAfterMilliseconds(headers?.['retry-after']) || 0,
          rateLimitResetMilliseconds(headers?.['x-ratelimit-reset']) || 0);
        delay = Math.max(Math.min(15 * 60 * 1000, serverDelay),
          failures >= 6 ? 15 * 60 * 1000 : Math.min(60000, 5000 * Math.pow(2, failures - 1)));
        this.log.warn(`SmartThings events unavailable${status ? ` (HTTP ${status})` : ''}; retrying in ${Math.ceil(delay / 1000)} seconds`);
      } finally {
        this.connection(false);
        this.stream?.destroy();
        this.controller?.abort();
        await this.removeSubscription();
      }
      if (!this.stopped) {
        await new Promise<void>(resolve => {
          this.wake = resolve;
          this.sleeper = setTimeout(resolve, delay + Math.random() * delay * 0.2);
        });
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.sleeper);
    this.wake?.();
    this.controller?.abort();
    this.stream?.destroy();
    await this.removeSubscription();
  }

  private async connect(): Promise<void> {
    this.controller = new AbortController();
    const created = await this.client.post('sse/subscriptions', { name: 'SmerdThings Homebridge',
      subscriptionFilters: subscriptionFilters(this.locationIds || this.ids, this.locationIds ? 'LOCATIONIDS' : 'DEVICEIDS') },
    { signal: this.controller.signal });
    if (typeof created.data.subscriptionId !== 'string' ||
      typeof created.data.registrationUrl !== 'string') {
      throw new Error('SmartThings did not return a subscription');
    }
    this.subscriptionId = created.data.subscriptionId;
    const url = validateSmartThingsURL(created.data.registrationUrl, true);
    const activationTimeout = setTimeout(() => this.controller?.abort(), 10000);
    let response;
    try {
      response = await this.client.get<Readable>(url, { responseType: 'stream', timeout: 0,
        headers: { Accept: 'text/event-stream' }, signal: this.controller.signal });
    } finally {
      clearTimeout(activationTimeout);
    }
    if (!String(response.headers['content-type']).includes('text/event-stream')) {
      response.data.destroy();
      throw new Error('SmartThings did not return an event stream');
    }
    const stream = response.data as Readable;
    this.stream = stream;
    stream.setEncoding('utf8');
    let welcomed = false;
    let goodbye = false;
    let idle: NodeJS.Timeout;
    const resetIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => this.controller?.abort(), 3 * 60 * 1000);
    };
    const parser = new SSEParser(frame => {
      if (this.stopped) {
        return;
      }
      if (frame.event === 'CONTROL_EVENT') {
        if (frame.data === 'goodbye') {
          goodbye = true;
          stream.destroy();
        } else if (frame.data === 'welcome' && !welcomed) {
          welcomed = true;
          this.connection(true);
          this.log.info('SmartThings pushed updates connected');
        }
        return;
      }
      if (welcomed && ['DEVICE_EVENT', 'DEVICE_HEALTH_EVENT'].includes(frame.event)) {
        try {
          const event = JSON.parse(frame.data) as SmartThingsEvent;
          if (event.eventType === frame.event) {
            this.deliver(event);
          }
        } catch {
          this.log.debug('Ignored an invalid SmartThings event');
        }
      }
    });
    resetIdle();
    try {
      for await (const chunk of stream) {
        resetIdle();
        parser.feed(String(chunk));
      }
    } catch (error) {
      if (!goodbye) {
        throw error;
      }
    } finally {
      clearTimeout(idle!);
    }
  }

  private async removeSubscription(): Promise<void> {
    const id = this.subscriptionId;
    this.subscriptionId = undefined;
    if (id) {
      await this.client.delete('sse/subscriptions/' + encodeURIComponent(id)).catch(() => undefined);
    }
  }
}

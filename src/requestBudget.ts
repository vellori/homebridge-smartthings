import { promises as fs } from 'fs';
import { saveCredentials } from './oauth';

/** Conservative rolling 31-day allowance. Account usage by other apps is not visible here. */
export class RequestBudget {
  private days?: Record<string, number>;
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly path: string, private readonly maximum = 90000, private readonly now = Date.now) {}

  reserve(statusRead: boolean): Promise<void> {
    const result = this.pending.then(() => this.reserveOne(statusRead));
    this.pending = result.catch(() => undefined);
    return result;
  }

  private async reserveOne(statusRead: boolean): Promise<void> {
    if (!this.days) {
      try {
        const value = JSON.parse(await fs.readFile(this.path, 'utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([key, count]) => !/^\d{4}-\d{2}-\d{2}$/.test(key) ||
            !Number.isSafeInteger(count) || Number(count) < 0)) {
          throw new Error('Invalid usage record');
        }
        this.days = value;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('Could not read the SmartThings request allowance record');
        }
        this.days = {};
      }
    }
    const today = new Date(this.now()).toISOString().slice(0, 10);
    const days = this.days!;
    const cutoff = new Date(this.now() - 31 * 86400000).toISOString().slice(0, 10);
    for (const day of Object.keys(days)) {
      if (day < cutoff) {
        delete days[day];
      }
    }
    const used = Object.values(days).reduce((sum, value) => sum + value, 0);
    // Reserve ten percent for commands and maintaining the event connection.
    if (used >= this.maximum * (statusRead ? 0.9 : 1)) {
      throw new Error('SmartThings local request allowance reached. Check usage in the Developer Console');
    }
    days[today] = (days[today] || 0) + 1;
    // Reuse the private atomic JSON writer. This file contains counts only, never tokens or device data.
    await saveCredentials(this.path, days);
  }
}

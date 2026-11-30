// The site name and footer line, which the sign-in page and the browser tab show before
// anyone has signed in. The server is the source of truth (`GET /api/site`); the last answer is
// kept on the device so an offline start, or a server that cannot be reached, still shows the
// name the administrator chose.

import { useSyncExternalStore } from 'react';
import { get } from './api';
import { readLocalJson, writeLocal } from './storage';

export interface Site {
  name: string;
  /** The footer line with its `{year}` and `{site_name}` placeholders still in place. */
  footer: string;
}

const KEY = 'unomail.site';

/** Before the first answer, and on a device that has never reached this server. */
const DEFAULT: Site = { name: 'unoMail', footer: '© {year} {site_name} by riko.dev' };

let current: Site = readLocalJson<Site>(KEY, DEFAULT);
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The name and footer as they stand now (the last answer, or the default). */
export const site = (): Site => current;

function update(next: Site) {
  // A new object: `useSyncExternalStore` compares by identity.
  current = next;
  for (const listener of listeners) listener();
}

/** Reads the name and footer from the server; a failure keeps the last known value. */
export async function loadSite(): Promise<void> {
  try {
    const data = await get<{ name?: string; footer?: string }>('/api/site');
    if (!data.name) return;
    const next: Site = { name: data.name, footer: typeof data.footer === 'string' ? data.footer : DEFAULT.footer };
    if (next.name === current.name && next.footer === current.footer) return;
    update(next);
    void writeLocal(KEY, JSON.stringify(next));
  } catch {
    // Offline, or the server is down: whatever was shown last stays.
  }
}

/** The site name and footer, re-rendering when they change. */
export function useSite(): Site {
  return useSyncExternalStore(subscribe, site, site);
}

/**
 * The footer line with its placeholders filled: `{year}` is the current year on this device (as
 * it always was) and `{site_name}` the site name. Unknown placeholders are left alone.
 */
export function renderFooter(text: string, name: string): string {
  return text.replaceAll('{year}', String(new Date().getFullYear())).replaceAll('{site_name}', name);
}

import { Injectable, effect, signal } from '@angular/core';

import { readStored, writeStored } from './storage';

export type Theme = 'light' | 'dark';

const THEME_KEY = 'audacity-web.theme';

/** Light or dark mode. Follows the system until the user picks one. */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<Theme>(this.initial());

  constructor() {
    effect(() => {
      document.documentElement.dataset['theme'] = this.theme();
    });
  }

  toggle(): void {
    this.theme.update((theme) => (theme === 'dark' ? 'light' : 'dark'));
    writeStored(THEME_KEY, this.theme());
  }

  private initial(): Theme {
    const stored = readStored<string>(THEME_KEY);
    if (stored === 'light' || stored === 'dark') {
      return stored;
    }
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
}

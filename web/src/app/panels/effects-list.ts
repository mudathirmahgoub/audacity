import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';

import { EFFECTS, EFFECT_GROUPS } from '../core/effects';

/** The effects, generators and analyzers, by group, with a filter. */
@Component({
  selector: 'app-effects-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="search">
      <i class="codicon codicon-search" aria-hidden="true"></i>
      <input
        type="search"
        placeholder="Filter effects"
        aria-label="Filter effects"
        [value]="query()"
        (input)="query.set($any($event.target).value)"
      />
    </div>
    <nav class="list" aria-label="Effects">
      @for (group of groups(); track group.name) {
        <h3>{{ group.name }}</h3>
        @for (fx of group.effects; track fx.id) {
          <button
            type="button"
            class="item"
            [attr.aria-current]="fx.id === active() ? 'true' : null"
            [title]="fx.description"
            (click)="picked.emit(fx.id)"
          >
            <i class="codicon {{ fx.icon }}" aria-hidden="true"></i>
            <span>{{ fx.name }}</span>
          </button>
        }
      } @empty {
        <p class="none">No effect matches “{{ query() }}”.</p>
      }
    </nav>
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      height: 100%;
      min-width: 240px;
    }
    .search {
      position: relative;
      flex: none;
      padding: 10px;
      border-bottom: 1px solid var(--border);
    }
    .search .codicon {
      position: absolute;
      top: 50%;
      left: 20px;
      transform: translateY(-50%);
      color: var(--text-faint);
    }
    .search input {
      width: 100%;
      height: var(--control-height);
      padding: 0 8px 0 30px;
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      background: var(--surface-0);
    }
    .list {
      flex: 1;
      overflow-y: auto;
      padding: 4px 6px 16px;
    }
    h3 {
      margin: 14px 8px 4px;
      color: var(--text-faint);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
    }
    .item {
      display: flex;
      align-items: center;
      gap: 9px;
      width: 100%;
      min-height: 30px;
      padding: 4px 10px;
      border: 0;
      border-radius: 5px;
      background: none;
      font-size: 13px;
      text-align: left;
    }
    .item:hover {
      background: var(--surface-2);
    }
    .item[aria-current='true'] {
      background: var(--accent-soft);
      color: var(--accent);
      font-weight: 600;
    }
    .item .codicon {
      color: var(--text-muted);
    }
    .item[aria-current='true'] .codicon {
      color: var(--accent);
    }
    .none {
      padding: 12px;
      color: var(--text-muted);
    }
  `,
})
export class EffectsList {
  readonly active = input<string | null>(null);
  readonly picked = output<string>();

  protected readonly query = signal('');
  protected readonly groups = computed(() => {
    const q = this.query().trim().toLowerCase();
    return EFFECT_GROUPS.map((name) => ({
      name,
      effects: EFFECTS.filter(
        (e) => e.group === name && (!q || e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)),
      ),
    })).filter((g) => g.effects.length);
  });
}

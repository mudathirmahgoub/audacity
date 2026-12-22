import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

import { Project } from '../core/project';

/** The undo history: click a step to go back (or forward) to it. */
@Component({
  selector: 'app-history-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <ol class="history">
      <li>
        <button type="button" [attr.aria-current]="project.history().current === 0 ? 'step' : null" (click)="project.jumpTo(0)">
          <i class="codicon codicon-circle-large-outline" aria-hidden="true"></i>
          <span>Start</span>
        </button>
      </li>
      @for (label of project.history().labels; track $index) {
        <li [class.future]="$index + 1 > project.history().current">
          <button
            type="button"
            [attr.aria-current]="project.history().current === $index + 1 ? 'step' : null"
            (click)="project.jumpTo($index + 1)"
          >
            <i class="codicon codicon-circle-small-filled" aria-hidden="true"></i>
            <span>{{ label }}</span>
          </button>
        </li>
      }
    </ol>
    @if (!project.history().labels.length) {
      <p class="hint">Edits appear here. Click one to undo back to it.</p>
    }
  `,
  styles: `
    .history {
      margin: 0;
      padding: 8px;
      list-style: none;
    }
    button {
      display: flex;
      align-items: center;
      gap: 8px;
      width: 100%;
      min-height: 30px;
      padding: 4px 10px;
      border: 0;
      border-radius: 5px;
      background: none;
      font-size: 13px;
      text-align: left;
    }
    button:hover {
      background: var(--surface-2);
    }
    button[aria-current='step'] {
      background: var(--accent-soft);
      color: var(--accent);
      font-weight: 600;
    }
    .future button {
      color: var(--text-faint);
      font-style: italic;
    }
    .codicon {
      color: var(--text-faint);
    }
    .hint {
      padding: 0 18px;
      color: var(--text-muted);
    }
  `,
})
export class HistoryPanel {
  protected readonly project = inject(Project);
}

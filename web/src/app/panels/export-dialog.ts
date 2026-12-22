import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal, viewChild } from '@angular/core';

import { formatBytes, formatTime } from '../core/format';
import { Project } from '../core/project';
import { WavFormat } from '../core/wav';

/** Export the mix of the audible tracks to a WAV file, made in the browser. */
@Component({
  selector: 'app-export-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog #dialog class="dialog" aria-labelledby="export-title" (close)="open.set(false)">
      <form method="dialog" (submit)="$event.preventDefault(); export()">
        <h2 id="export-title"><i class="codicon codicon-export" aria-hidden="true"></i> Export audio</h2>
        <label class="field">
          <span>File name</span>
          <input #name type="text" [value]="project.name()" required />
        </label>
        <label class="field">
          <span>Format</span>
          <select [value]="format()" (change)="format.set($any($event.target).value)">
            <option value="pcm16">WAV, signed 16-bit PCM (dithered)</option>
            <option value="pcm24">WAV, signed 24-bit PCM</option>
            <option value="float32">WAV, 32-bit float</option>
          </select>
        </label>
        <fieldset class="field">
          <legend>Channels</legend>
          <label><input type="radio" name="ch" [checked]="channels() === 2" (change)="channels.set(2)" /> Stereo</label>
          <label><input type="radio" name="ch" [checked]="channels() === 1" (change)="channels.set(1)" /> Mono</label>
        </fieldset>
        <fieldset class="field">
          <legend>Range</legend>
          <label><input type="radio" name="scope" [checked]="scope() === 'all'" (change)="scope.set('all')" /> The whole project</label>
          <label [class.disabled]="!project.hasSelection()">
            <input type="radio" name="scope" [disabled]="!project.hasSelection()" [checked]="scope() === 'selection'" (change)="scope.set('selection')" />
            The selection
          </label>
        </fieldset>
        <p class="summary">
          {{ formatTime(seconds()) }} at {{ project.rate() }} Hz, about {{ formatBytes(bytes()) }}. The audible tracks
          (not muted, or soloed) are mixed with their gain and pan.
        </p>
        <div class="buttons">
          <button type="button" class="btn" (click)="close()">Cancel</button>
          <button type="submit" class="btn btn-primary">
            <i class="codicon codicon-desktop-download" aria-hidden="true"></i> Export
          </button>
        </div>
      </form>
    </dialog>
  `,
  styleUrl: './dialog.css',
})
export class ExportDialog {
  protected readonly project = inject(Project);
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');
  private readonly nameInput = viewChild.required<ElementRef<HTMLInputElement>>('name');

  protected readonly open = signal(false);
  protected readonly format = signal<WavFormat>('pcm16');
  protected readonly channels = signal<1 | 2>(2);
  protected readonly scope = signal<'all' | 'selection'>('all');
  protected readonly formatTime = formatTime;
  protected readonly formatBytes = formatBytes;

  protected readonly seconds = computed(() => {
    const s = this.project.selection();
    return this.scope() === 'selection' && s.end > s.start ? s.end - s.start : this.project.duration();
  });
  protected readonly bytes = computed(() => {
    const per = this.format() === 'pcm16' ? 2 : this.format() === 'pcm24' ? 3 : 4;
    return 44 + Math.round(this.seconds() * this.project.rate()) * this.channels() * per;
  });

  show(): void {
    if (!this.project.tracks().length) {
      this.project.error('There is nothing to export yet.');
      return;
    }
    const tracks = this.project.tracks();
    this.channels.set(tracks.some((t) => t.channels.length === 2 || t.pan !== 0) ? 2 : 1);
    this.scope.set('all');
    this.dialog().nativeElement.showModal();
    this.open.set(true);
  }

  protected close(): void {
    this.dialog().nativeElement.close();
  }

  protected export(): void {
    const fileName = this.nameInput().nativeElement.value.trim() || 'audio';
    this.project.exportWav({ format: this.format(), channels: this.channels(), scope: this.scope(), fileName });
    this.close();
  }
}

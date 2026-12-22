import { ChangeDetectionStrategy, Component, ElementRef, inject, viewChild } from '@angular/core';

import { Engine } from '../core/engine';

const SHORTCUTS: [string, string][] = [
  ['Space', 'Play / stop'],
  ['Shift + Space', 'Play in a loop'],
  ['R', 'Record'],
  ['Ctrl/⌘ + Z, Ctrl/⌘ + Shift + Z', 'Undo, redo'],
  ['Ctrl/⌘ + X, C, V', 'Cut, copy, paste'],
  ['Delete', 'Delete the selection'],
  ['Ctrl/⌘ + T', 'Trim to the selection'],
  ['Ctrl/⌘ + L', 'Silence the selection'],
  ['Ctrl/⌘ + D', 'Duplicate the selection'],
  ['Ctrl/⌘ + A', 'Select all'],
  ['= / −, Ctrl/⌘ + wheel', 'Zoom in / out'],
  ['Ctrl/⌘ + F', 'Fit the project'],
  ['Ctrl/⌘ + E', 'Zoom to the selection'],
  ['Home / End', 'Cursor to the start / end'],
  ['Shift + wheel', 'Scroll in time'],
  ['Ctrl/⌘ + O', 'Open audio files'],
  ['Ctrl/⌘ + Shift + E', 'Export'],
];

@Component({
  selector: 'app-about-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <dialog #dialog class="dialog wide" aria-labelledby="about-title">
      <form method="dialog">
        <h2 id="about-title"><img src="logo.svg" alt="" height="22" /> Web</h2>
        <p>
          An audio editor that runs in this browser. Files are decoded, edited, processed and exported on this device:
          nothing is uploaded, and there is no server.
        </p>
        <p>
          The effects are Audacity’s own DSP, compiled from this repository to WebAssembly (<span class="mono">{{
            engine.version() ?? 'loading…'
          }}</span>): Biquad filters, EBU R128 loudness, the SoX reverb, the compressor and limiter of
          <span class="mono">au3-dynamic-range-processor</span>, and StaffPad time stretching and pitch shifting. The
          app is built with Angular.
        </p>
        <h3>Keyboard</h3>
        <table>
          @for (s of shortcuts; track s[0]) {
            <tr><td class="keys">{{ s[0] }}</td><td>{{ s[1] }}</td></tr>
          }
        </table>
        <p class="license">Audacity is free software, licensed under the GNU GPL, version 3.</p>
        <div class="buttons">
          <button class="btn btn-primary" value="close">Close</button>
        </div>
      </form>
    </dialog>
  `,
  styleUrl: './dialog.css',
})
export class AboutDialog {
  protected readonly engine = inject(Engine);
  protected readonly shortcuts = SHORTCUTS;
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  show(): void {
    this.dialog().nativeElement.showModal();
  }
}

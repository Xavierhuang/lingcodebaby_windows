import { api } from "./api";
import { confirmDialog } from "./ui";

// Speech is opt-in per window. The operating system owns recognition. A
// completed phrase only changes the draft and must never trigger Send.
export class Dictation {
  private accepted = false;
  private generation = 0;
  private recording = false;
  private button: HTMLButtonElement;
  private status: HTMLElement;
  private input: HTMLTextAreaElement;

  constructor(host: HTMLElement, input: HTMLTextAreaElement) {
    this.button = host.querySelector(".dictate")!;
    this.status = host.querySelector(".voice-status")!;
    this.input = input;
    this.button.hidden = !/Windows/i.test(navigator.userAgent) && !import.meta.env.DEV;
    this.button.onclick = () => { if (this.recording) this.cancel(); else void this.start(); };
    window.addEventListener("keydown", e => {
      if (this.recording && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.cancel();
      }
    }, true);
  }

  private listening(on: boolean) {
    this.recording = on;
    this.button.title = on ? "Cancel dictation (Esc)" : "Dictate a message";
    this.button.setAttribute("aria-label", this.button.title);
    this.button.setAttribute("aria-pressed", String(on));
  }

  cancel() {
    ++this.generation;
    this.status.textContent = "";
    if (!this.recording) return;
    this.listening(false);
    void api.cancelVoice().catch(() => { this.status.textContent = "Windows could not cancel dictation."; });
  }

  private async start() {
    const current = ++this.generation;
    if (!this.accepted) {
      const ok = await confirmDialog("Use Windows dictation? Windows may send speech to Microsoft for online recognition. Speak one phrase, then pause. You can edit the text before sending.", "Start dictation");
      if (!ok || current !== this.generation) return;
      this.accepted = true;
    }
    this.input.focus();
    this.listening(true);
    this.status.textContent = "Listening… Pause to finish or press Esc to cancel.";
    try {
      const words = (await api.dictate()).trim();
      if (current !== this.generation) return;
      this.status.textContent = words ? "" : "No speech recognized. Try again or use Win+H.";
      if (words) {
        const start = this.input.selectionStart;
        const prefix = start && !/\s/.test(this.input.value[start - 1]) ? " " : "";
        const end = this.input.selectionEnd;
        const suffix = end < this.input.value.length && !/\s/.test(this.input.value[end]) ? " " : "";
        this.input.setRangeText(prefix + words + suffix, start, end, "end");
        this.input.dispatchEvent(new Event("input"));
        this.input.focus();
      }
    } catch (e) {
      if (current === this.generation) this.status.textContent = String(e);
    } finally {
      if (current === this.generation) this.listening(false);
    }
  }
}

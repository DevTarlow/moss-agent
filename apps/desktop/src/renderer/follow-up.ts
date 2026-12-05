/**
 * The follow-up window's clock.
 *
 * The window is what makes "and the other one" a second turn instead of a
 * second press, and the seconds in it belong to the person. Measured on the wall
 * clock they did not: the window was armed when the person stopped talking, so a
 * turn that thought for a moment and an answer that was read aloud spent it
 * before the answer had even been heard — and the one moment the window exists
 * for, the follow-up, arrived after it had closed.
 *
 * So this clock counts only the time the app is quiet. It is held while a turn
 * runs and while a reply is being read out, and it resumes when the app stops:
 * the seconds the setting promises are seconds in which the person has the
 * floor. It lives outside the hook so the arithmetic can be tested without a
 * microphone or a DOM.
 */
export class FollowUpWindow {
  /** Quiet milliseconds banked before the current stretch. */
  private banked = 0;
  /** When the running stretch began, or null while the clock is held. */
  private since: number | null;
  /** When the window closes, in quiet milliseconds. Zero means closed. */
  private deadline = 0;

  constructor(now: number) {
    this.since = now;
  }

  /** The app took the floor: a turn is running, or a reply is being read out. */
  hold(now: number): void {
    if (this.since === null) {
      return;
    }
    this.banked += now - this.since;
    this.since = null;
  }

  /** The app is quiet again, and the window's clock runs from here. */
  resume(now: number): void {
    this.since ??= now;
  }

  /**
   * Open the window, or extend it, from this moment.
   *
   * Armed while the app holds the floor is armed for when it lets go: the
   * deadline is written in quiet time, so the person gets the whole of it once
   * the answer has finished.
   */
  arm(now: number, seconds: number): void {
    this.deadline = this.quiet(now) + seconds * 1000;
  }

  /** Close the window now: the next sentence has to name the app. */
  close(): void {
    this.deadline = 0;
  }

  /** Whether a phrase may be left out right now. */
  isOpen(now: number): boolean {
    return this.deadline > 0 && this.quiet(now) < this.deadline;
  }

  private quiet(now: number): number {
    return this.since === null ? this.banked : this.banked + (now - this.since);
  }
}

/**
 * The two global shortcuts, in one place.
 *
 * The main process registers them and the About card prints them, so the string
 * a person reads is the accelerator that is actually bound. Electron's spelling
 * is used because it is the same on every platform: `CommandOrControl` is Command
 * on macOS and Control elsewhere.
 */
export const SHORTCUTS = {
  /** Show or hide the floating companion, from anywhere. */
  toggleCompanion: 'CommandOrControl+Shift+Space',
  /** Open Settings, whether or not a window is up. */
  openSettings: 'CommandOrControl+Shift+,',
} as const;

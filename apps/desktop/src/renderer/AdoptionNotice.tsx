import type {AdoptionReport} from '@moss/core';

const ENTRY_LABELS: Record<string, string> = {
  'settings.json': 'settings',
  'memory.md': 'memory',
};

/** The sentence the window shows about a one-time takeover, or why it was skipped. */
export function adoptionNoticeText(report: AdoptionReport): string {
  if (report.kind === 'left') {
    return `Left your previous Moss Agent folder alone: ${report.reason}.`;
  }
  const entries = report.entries.map((entry) => ENTRY_LABELS[entry] ?? entry);
  const copied = entries.length === 0 ? 'your data' : entries.join(', ');
  return `Copied your previous Moss Agent data from ${report.from}: ${copied}.`;
}

/** A dismissible banner naming what the takeover copied, or why it left the old folder. */
export function AdoptionNotice({
  report,
  onDismiss,
}: {
  report: AdoptionReport;
  onDismiss: () => void;
}) {
  return (
    <div className="adoption-notice" role="status">
      <span>{adoptionNoticeText(report)}</span>
      <button
        type="button"
        className="button-quiet"
        aria-label="Dismiss previous install notice"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}

/**
 * A named area of the one settings screen.
 *
 * Settings grew a card at a time and reached twenty-two headings; folding each
 * card put its shape back on one screen, but a flat list of twenty-two folds is
 * still a list nobody can scan. These two components are the answer: the four
 * everyday areas are titled sections that hold their cards, and the power-user
 * cards live behind one **Advanced / Harness** fold.
 *
 * **This is layout, not a mode.** Nothing here decides which controls exist —
 * every card is still on the one screen, and the fold is one click away. That
 * distinction is the reason the settings screen has no simple/power switch any
 * more, and a second mechanism that hid controls again would be the same
 * mistake with a different label.
 *
 * The fold's open state is kept in `expandedSections` under its title, the same
 * list every card uses, because that list is already the file's memory of where
 * somebody was looking.
 */
import type {ReactNode} from 'react';

/** An always-open area: the title, its one-line explanation, and its cards. */
export function SettingsArea({
  title,
  blurb,
  children,
}: {
  title: string;
  /** One sentence saying what the area is for; the cards explain themselves. */
  blurb?: string;
  children: ReactNode;
}): React.JSX.Element {
  const id = areaId(title);
  return (
    <section className="settings-area" aria-labelledby={id}>
      <h2 className="settings-area-title" id={id}>
        {title}
      </h2>
      {blurb !== undefined && <p className="settings-area-blurb">{blurb}</p>}
      <div className="settings-area-cards">{children}</div>
    </section>
  );
}

/** A stable id per area title, for `aria-labelledby`. */
function areaId(title: string): string {
  return `settings-area-${title.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}`;
}

/**
 * Lucide icons from the design assets (UI/UX 2 §5): 16 px, currentColor. The SVG files are part of
 * this repository, so inlining their markup is safe; it lets CSS set size and stroke.
 */
const SOURCES = import.meta.glob<string>('@ui-assets/icons/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const ICONS = new Map<string, string>(
  Object.entries(SOURCES).map(([path, svg]) => [
    path.slice(path.lastIndexOf('/') + 1, -'.svg'.length),
    svg.replace(/<!--[\s\S]*?-->/g, '').trim(),
  ]),
);

export type IconName =
  | 'activity'
  | 'arrow-down-right'
  | 'arrow-up-right'
  | 'ban'
  | 'bell'
  | 'calendar'
  | 'chevron-down'
  | 'chevron-right'
  | 'circle-check'
  | 'circle-dashed'
  | 'circle-x'
  | 'clock'
  | 'copy'
  | 'credit-card'
  | 'download'
  | 'external-link'
  | 'eye'
  | 'file-text'
  | 'filter'
  | 'gauge'
  | 'info'
  | 'key-round'
  | 'layers'
  | 'layout-dashboard'
  | 'log-out'
  | 'plus'
  | 'receipt'
  | 'refresh-cw'
  | 'rotate-ccw'
  | 'scroll-text'
  | 'search'
  | 'settings'
  | 'triangle-alert'
  | 'undo-2'
  | 'users'
  | 'wallet'
  | 'webhook';

export function Icon({ name, size = 16 }: { name: IconName; size?: 14 | 16 }) {
  return (
    <span
      className={`ic ic-${String(size)}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICONS.get(name) ?? '' }}
    />
  );
}

import { Icon, type IconName } from './icon.tsx';

const ICON_SIZE = { sm: 24, md: 36, lg: 30, wide: 72 } as const;

/**
 * A product's picture, or, without one, a quiet placeholder: sand and a line
 * icon of what it is (A-218), never an empty box. Decorative either way (the
 * name is always written next to it).
 */
export function ProductImage({
  src,
  icon = 'offer',
  size = 'md',
}: {
  readonly src: string | null;
  /** What is drawn without a picture: a cup, a glass, a plate. */
  readonly icon?: IconName;
  /** sm 56 px, md 88 px (a list), lg 72 px rounded (a basket line), wide (a sheet's header). */
  readonly size?: 'sm' | 'md' | 'lg' | 'wide';
}) {
  const className = `tf-product-image tf-product-image--${size}`;
  if (src !== null) {
    return <img className={className} src={src} alt="" loading="lazy" decoding="async" />;
  }
  return (
    <span className={`${className} tf-product-image--placeholder`} aria-hidden="true">
      <Icon name={icon} size={ICON_SIZE[size]} />
    </span>
  );
}

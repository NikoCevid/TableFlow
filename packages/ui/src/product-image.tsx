import { Icon } from './icon.tsx';

/**
 * A product's picture, or, without one, a quiet placeholder: sand, a line icon
 * and the name's initial in the display serif, never an empty box. Decorative
 * either way (the name is always written next to it).
 */
export function ProductImage({
  src,
  name,
  size = 'md',
}: {
  readonly src: string | null;
  readonly name: string;
  /** sm 56 px, md 88 px (a list), lg 72 px rounded (a basket line), wide (a sheet's header). */
  readonly size?: 'sm' | 'md' | 'lg' | 'wide';
}) {
  const className = `tf-product-image tf-product-image--${size}`;
  if (src !== null) {
    return <img className={className} src={src} alt="" loading="lazy" decoding="async" />;
  }
  const initial = /\p{L}/u.exec(name)?.[0]?.toLocaleUpperCase('hr') ?? '';
  return (
    <span className={`${className} tf-product-image--placeholder`} aria-hidden="true">
      <span className="tf-product-image__initial">{initial}</span>
      <span className="tf-product-image__icon">
        <Icon name="coffee" size={size === 'wide' ? 22 : 16} />
      </span>
    </span>
  );
}

import type { ReactNode } from 'react';

/**
 * The drawings of a floor plan: our own simple shapes, coloured by the
 * `--tf-fp-*` tokens. Each shape is drawn in its own box (0..w, 0..h); the caller
 * places and turns it. No state, no rules, no texts of its own.
 */

export type FloorPlanShapeType =
  | 'table'
  | 'zone'
  | 'wall'
  | 'door'
  | 'window'
  | 'bar'
  | 'bar_stool'
  | 'wc'
  | 'kitchen'
  | 'plant'
  | 'pillar'
  | 'label';

export interface FloorPlanShapeProps {
  readonly type: FloorPlanShapeType;
  readonly w: number;
  readonly h: number;
  readonly shape?: 'round' | 'square' | 'rectangle';
  readonly material?: 'wood' | 'tile' | 'terrace' | 'carpet';
  /** A label's text, or the name written on a room ("ŠANK", "WC"). */
  readonly text?: string;
  /** Chairs around a table, in the table's own coordinates. */
  readonly seats?: readonly { readonly x: number; readonly y: number; readonly rotation: number }[];
  /** The number shown on a table. */
  readonly number?: string;
  /** A table's state on the board (phase c); `free` draws it neutral. */
  readonly tone?: 'free' | 'new' | 'accepted' | 'pending';
}

/** Patterns of the floors. Once per drawing, inside its `<svg>`. */
export function FloorPlanDefs() {
  return (
    <defs>
      <pattern id="tf-fp-wood" width="40" height="160" patternUnits="userSpaceOnUse">
        <rect width="40" height="160" className="tf-fp-wood" />
        <path d="M0 0V160M20 60h20" className="tf-fp-wood-line" />
      </pattern>
      <pattern id="tf-fp-tile" width="60" height="60" patternUnits="userSpaceOnUse">
        <rect width="60" height="60" className="tf-fp-tile" />
        <path d="M0 0H60M0 0V60" className="tf-fp-tile-line" />
      </pattern>
      <pattern id="tf-fp-terrace" width="160" height="30" patternUnits="userSpaceOnUse">
        <rect width="160" height="30" className="tf-fp-terrace" />
        <path d="M0 0H160" className="tf-fp-terrace-line" />
      </pattern>
      <pattern id="tf-fp-carpet" width="30" height="30" patternUnits="userSpaceOnUse">
        <rect width="30" height="30" className="tf-fp-carpet" />
        <circle cx="15" cy="15" r="2" className="tf-fp-carpet-dot" />
      </pattern>
    </defs>
  );
}

/** A piece of furniture, a floor or a wall, drawn in its own box. */
export function FloorPlanShape(props: FloorPlanShapeProps): ReactNode {
  const { type, w, h } = props;
  const radius = Math.min(w, h);
  switch (type) {
    case 'table':
      return <TableShape {...props} />;
    case 'zone':
      return (
        <rect
          width={w}
          height={h}
          className={`tf-fp-zone tf-fp-zone--${props.material ?? 'wood'}`}
        />
      );
    case 'wall':
      return <rect width={w} height={h} className="tf-fp-wall" />;
    case 'window':
      return (
        <g>
          <rect width={w} height={h} className="tf-fp-window" />
          <line x1={0} y1={h / 2} x2={w} y2={h / 2} className="tf-fp-window-line" />
        </g>
      );
    case 'door':
      return (
        <g>
          <rect width={w} height={Math.min(8, h)} className="tf-fp-door" />
          <path d={`M0 0 A ${w} ${h} 0 0 0 ${w} ${h}`} className="tf-fp-door-swing" />
        </g>
      );
    case 'bar':
      return (
        <g>
          <rect width={w} height={h} rx={Math.min(h / 2, 30)} className="tf-fp-bar" />
          {props.text === undefined ? null : (
            <Caption w={w} h={h} text={props.text} className="tf-fp-bar-text" />
          )}
        </g>
      );
    case 'bar_stool':
      return <circle cx={w / 2} cy={h / 2} r={radius / 2} className="tf-fp-stool" />;
    case 'wc':
    case 'kitchen':
      return (
        <g>
          <rect width={w} height={h} className={`tf-fp-room tf-fp-room--${type}`} />
          {props.text === undefined ? null : (
            <Caption w={w} h={h} text={props.text} className="tf-fp-room-text" />
          )}
        </g>
      );
    case 'plant':
      return (
        <g>
          {[0, 72, 144, 216, 288].map((angle) => (
            <ellipse
              key={angle}
              cx={w / 2}
              cy={h / 2 - radius / 4}
              rx={radius / 6}
              ry={radius / 4}
              transform={`rotate(${String(angle)} ${String(w / 2)} ${String(h / 2)})`}
              className="tf-fp-leaf"
            />
          ))}
          <circle cx={w / 2} cy={h / 2} r={radius / 8} className="tf-fp-plant-heart" />
        </g>
      );
    case 'pillar':
      return <rect width={w} height={h} className="tf-fp-pillar" />;
    case 'label':
      return <Caption w={w} h={h} text={props.text ?? ''} className="tf-fp-label" />;
  }
}

function TableShape({
  w,
  h,
  shape = 'square',
  seats = [],
  number,
  tone = 'free',
}: FloorPlanShapeProps) {
  const chair = Math.max(14, Math.min(w, h) * 0.28);
  return (
    <g className={`tf-fp-table tf-fp-table--${tone}`}>
      {seats.map((seat, index) => (
        <rect
          key={index}
          x={seat.x - chair / 2}
          y={seat.y - chair / 3}
          width={chair}
          height={(chair * 2) / 3}
          rx={chair / 4}
          transform={`rotate(${String(seat.rotation)} ${String(seat.x)} ${String(seat.y)})`}
          className="tf-fp-chair"
        />
      ))}
      {shape === 'round' ? (
        <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} className="tf-fp-table-top" />
      ) : (
        <rect width={w} height={h} rx={Math.min(w, h) * 0.12} className="tf-fp-table-top" />
      )}
      {number === undefined ? null : (
        <text
          x={w / 2}
          y={h / 2}
          dominantBaseline="central"
          textAnchor="middle"
          fontSize={Math.max(16, Math.min(w, h) * 0.32)}
          className="tf-fp-table-number"
        >
          {number}
        </text>
      )}
    </g>
  );
}

function Caption({
  w,
  h,
  text,
  className,
}: {
  readonly w: number;
  readonly h: number;
  readonly text: string;
  readonly className: string;
}) {
  return (
    <text
      x={w / 2}
      y={h / 2}
      dominantBaseline="central"
      textAnchor="middle"
      fontSize={Math.max(14, Math.min(h * 0.45, (w / Math.max(text.length, 1)) * 1.4, 40))}
      className={className}
    >
      {text}
    </text>
  );
}

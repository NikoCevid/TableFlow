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
  /**
   * A table's state: `free` neutral; `new` and `accepted` on the board;
   * `pending` made on the editor and waiting for the plan's publication.
   */
  readonly tone?: 'free' | 'new' | 'accepted' | 'pending';
  /** A short text in a pill above a table ("Nova (2)", "Prihvaćeno", "čeka objavu"). */
  readonly badge?: string;
  /** An icon at the start of the pill: a bell (a new order), an alarm clock (past the threshold). */
  readonly badgeIcon?: 'bell' | 'alarm';
  /** A tick on the table's corner: accepted is shown by more than its colour. */
  readonly mark?: 'check' | 'pending';
  /** What the mark means, shown as its tooltip ("čeka objavu"). */
  readonly markTitle?: string;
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
      <radialGradient id="tf-fp-pillar" cx="35%" cy="35%" r="75%">
        <stop offset="0%" className="tf-fp-pillar-light" />
        <stop offset="100%" className="tf-fp-pillar-dark" />
      </radialGradient>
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
      return <PillarShape w={w} h={h} />;
    case 'label':
      return <Caption w={w} h={h} text={props.text ?? ''} className="tf-fp-label" />;
  }
}

/** A column: round when its box is square, lit from the top left, with a shadow. */
function PillarShape({ w, h }: { readonly w: number; readonly h: number }) {
  const shadow = Math.max(3, Math.min(w, h) * 0.12);
  if (w === h) {
    return (
      <g>
        <circle cx={w / 2 + shadow} cy={h / 2 + shadow} r={w / 2} className="tf-fp-shadow" />
        <circle cx={w / 2} cy={h / 2} r={w / 2} className="tf-fp-pillar" />
      </g>
    );
  }
  const corner = Math.min(w, h) * 0.15;
  return (
    <g>
      <rect x={shadow} y={shadow} width={w} height={h} rx={corner} className="tf-fp-shadow" />
      <rect width={w} height={h} rx={corner} className="tf-fp-pillar" />
    </g>
  );
}

function TableShape({
  w,
  h,
  shape = 'square',
  seats = [],
  number,
  tone = 'free',
  badge,
  badgeIcon,
  mark,
  markTitle,
}: FloorPlanShapeProps) {
  const chair = Math.max(14, Math.min(w, h) * 0.28);
  const corner = Math.min(w, h) * 0.12;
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
        <rect width={w} height={h} rx={corner} className="tf-fp-table-top" />
      )}
      {tone === 'new' ? (
        // The inner line of the double border, seen only with less motion (A-212 C).
        shape === 'round' ? (
          <ellipse
            cx={w / 2}
            cy={h / 2}
            rx={Math.max(1, w / 2 - 7)}
            ry={Math.max(1, h / 2 - 7)}
            className="tf-fp-inner"
          />
        ) : (
          <rect
            x={7}
            y={7}
            width={Math.max(1, w - 14)}
            height={Math.max(1, h - 14)}
            rx={Math.max(0, corner - 7)}
            className="tf-fp-inner"
          />
        )
      ) : null}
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
      {mark === 'check' ? <Tick x={w} y={0} size={Math.max(26, Math.min(w, h) * 0.34)} /> : null}
      {mark === 'pending' ? (
        <Clock x={w} y={0} size={Math.max(26, Math.min(w, h) * 0.34)} title={markTitle} />
      ) : null}
      {badge === undefined ? null : <Pill w={w} top={-chair * 0.7} text={badge} icon={badgeIcon} />}
    </g>
  );
}

/** A clock in a circle on a table's corner, inside the table's own box: it covers nothing else. */
function Clock({
  x,
  y,
  size,
  title,
}: {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly title: string | undefined;
}) {
  const r = size / 2;
  return (
    <g transform={`translate(${String(x - r)} ${String(y + r)})`} className="tf-fp-clock">
      {title === undefined ? null : <title>{title}</title>}
      <circle r={r} className="tf-fp-clock-face" />
      <path
        d={`M0 ${String(-r * 0.55)} V0 L${String(r * 0.4)} ${String(r * 0.3)}`}
        className="tf-fp-clock-hands"
        strokeWidth={Math.max(2.5, r * 0.2)}
      />
    </g>
  );
}

/** A tick in a circle on a table's corner. */
function Tick({ x, y, size }: { readonly x: number; readonly y: number; readonly size: number }) {
  const r = size / 2;
  return (
    <g transform={`translate(${String(x - r * 0.4)} ${String(y + r * 0.4)})`}>
      <circle r={r} className="tf-fp-tick" />
      <path
        d={`M${String(-r * 0.45)} 0 L${String(-r * 0.1)} ${String(r * 0.35)} L${String(r * 0.5)} ${String(-r * 0.35)}`}
        className="tf-fp-tick-mark"
        strokeWidth={Math.max(2.5, r * 0.22)}
      />
    </g>
  );
}

/** A label in a rounded pill, centred above a table. */
function Pill({
  w,
  top,
  text,
  icon,
}: {
  readonly w: number;
  readonly top: number;
  readonly text: string;
  readonly icon?: 'bell' | 'alarm' | undefined;
}) {
  const height = 38;
  const glyph = icon === undefined ? 0 : 26;
  const width = Math.max(70, text.length * 13.5 + 28 + glyph);
  return (
    <g transform={`translate(${String(w / 2 - width / 2)} ${String(top - height - 6)})`}>
      <rect width={width} height={height} rx={height / 2} className="tf-fp-pill" />
      {icon === undefined ? null : <PillIcon x={14} y={(height - 22) / 2} icon={icon} />}
      <text
        x={(width + glyph) / 2}
        y={height / 2}
        dominantBaseline="central"
        textAnchor="middle"
        fontSize={22}
        className="tf-fp-pill-text"
      >
        {text}
      </text>
    </g>
  );
}

/** A bell (a new order) or an alarm clock (past the threshold) at a pill's start, 22 units square. */
function PillIcon({
  x,
  y,
  icon,
}: {
  readonly x: number;
  readonly y: number;
  readonly icon: 'bell' | 'alarm';
}) {
  return (
    <g
      transform={`translate(${String(x)} ${String(y)}) scale(${String(22 / 24)})`}
      className="tf-fp-pill-icon"
      data-icon={icon}
    >
      {icon === 'bell' ? (
        <>
          <path d="M12 3a6 6 0 0 0-6 6v4l-2 3h16l-2-3V9a6 6 0 0 0-6-6z" />
          <path d="M10 19a2 2 0 0 0 4 0" className="tf-fp-pill-icon-line" />
        </>
      ) : (
        <>
          <circle cx={12} cy={13} r={7} className="tf-fp-pill-icon-line" />
          <path d="M12 9v4l3 2M4 6l3-3M20 6l-3-3" className="tf-fp-pill-icon-line" />
        </>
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

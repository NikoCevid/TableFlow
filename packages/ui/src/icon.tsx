import {
  ArrowLeft,
  ArrowRight,
  Ban,
  Beer,
  Bell,
  BellOff,
  Building2,
  CakeSlice,
  ChartColumn,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  Citrus,
  ClipboardList,
  Clock,
  Coffee,
  Copy,
  Croissant,
  CupSoda,
  Download,
  Ellipsis,
  FileText,
  GlassWater,
  History,
  IceCreamCone,
  Info,
  LayoutDashboard,
  Leaf,
  LogOut,
  type LucideIcon,
  MapPin,
  Martini,
  Maximize,
  Menu,
  MessageSquare,
  Milk,
  Minus,
  Moon,
  Pencil,
  Plus,
  Printer,
  QrCode,
  Redo2,
  RefreshCw,
  Sandwich,
  ScrollText,
  Search,
  Settings,
  ShoppingBag,
  Store,
  Sun,
  SunMoon,
  Trash2,
  TriangleAlert,
  Undo2,
  User,
  Users,
  Utensils,
  Wifi,
  WifiOff,
  Wine,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Button, type ButtonProps } from './button.tsx';

/**
 * Line icons (Lucide, ISC licence), 24×24, drawn in the current colour. The
 * apps name them here and never import the library themselves (A-191).
 */
const ICONS = {
  undo: Undo2,
  redo: Redo2,
  'zoom-in': ZoomIn,
  'zoom-out': ZoomOut,
  fit: Maximize,
  left: ChevronLeft,
  right: ChevronRight,
  down: ChevronDown,
  back: ArrowLeft,
  forward: ArrowRight,
  close: X,
  check: Check,
  bell: Bell,
  'bell-off': BellOff,
  refresh: RefreshCw,
  plan: LayoutDashboard,
  list: ClipboardList,
  offer: Utensils,
  search: Search,
  plus: Plus,
  minus: Minus,
  history: History,
  settings: Settings,
  help: CircleHelp,
  users: Users,
  user: User,
  qr: QrCode,
  venue: Store,
  building: Building2,
  note: MessageSquare,
  clock: Clock,
  coffee: Coffee,
  copy: Copy,
  more: Ellipsis,
  logout: LogOut,
  online: Wifi,
  offline: WifiOff,
  edit: Pencil,
  delete: Trash2,
  menu: Menu,
  chart: ChartColumn,
  audit: ScrollText,
  cart: ShoppingBag,
  leaf: Leaf,
  print: Printer,
  'theme-auto': SunMoon,
  'theme-light': Sun,
  'theme-dark': Moon,
  download: Download,
  success: CircleCheck,
  error: CircleAlert,
  ban: Ban,
  warning: TriangleAlert,
  info: Info,
  pin: MapPin,
  document: FileText,
  // A product without a picture (A-218): what it is.
  soda: CupSoda,
  water: GlassWater,
  citrus: Citrus,
  milk: Milk,
  beer: Beer,
  wine: Wine,
  cocktail: Martini,
  croissant: Croissant,
  sandwich: Sandwich,
  cake: CakeSlice,
  'ice-cream': IceCreamCone,
} satisfies Record<string, LucideIcon>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 20 }: { readonly name: IconName; readonly size?: number }) {
  const Drawn = ICONS[name];
  return (
    <Drawn
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      focusable="false"
      className="tf-icon"
    />
  );
}

export interface IconButtonProps extends Omit<ButtonProps, 'children'> {
  readonly icon: IconName;
  /** The name of the action: written next to the icon, its tooltip and accessible name. */
  readonly label: string;
  /** Only the icon on screen; the label stays the accessible name and the tooltip. */
  readonly iconOnly?: boolean;
  readonly children?: ReactNode;
}

/** A button with an icon and its name, at least 44×44 px. */
export function IconButton({
  icon,
  label,
  iconOnly = false,
  variant = 'ghost',
  className,
  children,
  ...rest
}: IconButtonProps) {
  return (
    <Button
      {...rest}
      variant={variant}
      title={label}
      aria-label={iconOnly ? label : undefined}
      className={['tf-icon-button', className].filter(Boolean).join(' ')}
    >
      <Icon name={icon} />
      {iconOnly ? null : <span className="tf-icon-button__label">{label}</span>}
      {children}
    </Button>
  );
}

// Minimalist Theme & Color Engine for NoteJotter (Windows & Android)
// 5 mainstream notepad styles × 6 curated color tints = 30 cohesive looks

export type ThemeStyleId = 'notepad' | 'clean' | 'dark' | 'sepia' | 'slate';
export type ThemeColorId = 'default' | 'amber' | 'sage' | 'sky' | 'rose' | 'lavender';

export interface ThemeStyleOption {
  id: ThemeStyleId;
  label: string;
  previewBg: string;
  previewHeader: string;
  isDark: boolean;
}

export interface ThemeColorOption {
  id: ThemeColorId;
  label: string;
  swatch: string;
}

export interface ResolvedTheme {
  style: ThemeStyleId;
  color: ThemeColorId;
  isDark: boolean;
  showLines: boolean;
  showMarginRule: boolean;
  fontFamily: string;
  headerBg: string;
  headerText: string;
  headerMuted: string;
  headerBorder: string;
  overlayBg: string;
  overlaySymbol: string;
  paperBg: string;
  paperText: string;
  paperPlaceholder: string;
  lineColor: string;
  marginRuleColor: string;
  dateAccent: string;
  dateMuted: string;
  borderSubtle: string;
  footerBg: string;
  footerIcon: string;
  stripBg: string;
  stripCardBg: string;
  stripBorder: string;
  stripText: string;
  stripMuted: string;
  sidebarBg: string;
  sidebarText: string;
  accentBg: string;
  accentText: string;
}

export const THEME_STYLES: ThemeStyleOption[] = [
  { id: 'notepad', label: 'Notepad', previewBg: '#fbf5cd', previewHeader: '#452315', isDark: false },
  { id: 'clean', label: 'Apple Clean', previewBg: '#ffffff', previewHeader: '#f5f5f4', isDark: false },
  { id: 'dark', label: 'Midnight', previewBg: '#141416', previewHeader: '#1c1c1f', isDark: true },
  { id: 'sepia', label: 'Warm Sepia', previewBg: '#f4ecd8', previewHeader: '#e8dcc0', isDark: false },
  { id: 'slate', label: 'Ocean', previewBg: '#0f172a', previewHeader: '#1e293b', isDark: true },
];

export const THEME_COLORS: ThemeColorOption[] = [
  { id: 'default', label: 'Classic', swatch: '#a16207' },
  { id: 'amber', label: 'Amber', swatch: '#d97706' },
  { id: 'sage', label: 'Sage', swatch: '#15803d' },
  { id: 'sky', label: 'Sky', swatch: '#0284c7' },
  { id: 'rose', label: 'Rose', swatch: '#be123c' },
  { id: 'lavender', label: 'Violet', swatch: '#7c3aed' },
];

const STORAGE_STYLE_KEY = 'notejotter_theme_style';
const STORAGE_COLOR_KEY = 'notejotter_theme_color';

export function loadSavedThemeStyle(): ThemeStyleId {
  if (typeof window === 'undefined') return 'notepad';
  try {
    const v = localStorage.getItem(STORAGE_STYLE_KEY) as ThemeStyleId | null;
    if (v && THEME_STYLES.some((s) => s.id === v)) return v;
  } catch {}
  return 'notepad';
}

export function loadSavedThemeColor(): ThemeColorId {
  if (typeof window === 'undefined') return 'default';
  try {
    const v = localStorage.getItem(STORAGE_COLOR_KEY) as ThemeColorId | null;
    if (v && THEME_COLORS.some((c) => c.id === v)) return v;
  } catch {}
  return 'default';
}

export function saveThemeSelection(style: ThemeStyleId, color: ThemeColorId): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_STYLE_KEY, style);
    localStorage.setItem(STORAGE_COLOR_KEY, color);
  } catch {}
}

// Curated tint maps for light & dark themes so every Style × Color pair stays legible & minimalist
const LIGHT_TINTS: Record<
  ThemeColorId,
  {
    paper: string;
    header: string;
    footer: string;
    strip: string;
    card: string;
    border: string;
    accent: string;
    sidebar: string;
    leatherHeader: string;
  }
> = {
  default: {
    paper: '#ffffff',
    header: '#f5f5f4',
    footer: '#f5f5f4',
    strip: '#f5f5f4',
    card: '#ffffff',
    border: '#e5e5e4',
    accent: '#b45309',
    sidebar: 'linear-gradient(to bottom, #27272a, #18181b)',
    leatherHeader: 'linear-gradient(to bottom, #452315, #34180d)',
  },
  amber: {
    paper: '#fef9e7',
    header: '#f7ecc5',
    footer: '#f5e7b8',
    strip: '#f5e9c2',
    card: '#fffcf0',
    border: '#e6d69c',
    accent: '#b45309',
    sidebar: 'linear-gradient(to bottom, #452315, #2b140a)',
    leatherHeader: 'linear-gradient(to bottom, #5c2d16, #3d1c0d)',
  },
  sage: {
    paper: '#f1f8f4',
    header: '#e1f0e8',
    footer: '#dfeee6',
    strip: '#e3f1e9',
    card: '#f8fcfa',
    border: '#c7dfd1',
    accent: '#15803d',
    sidebar: 'linear-gradient(to bottom, #143628, #0c2219)',
    leatherHeader: 'linear-gradient(to bottom, #1b4332, #122d22)',
  },
  sky: {
    paper: '#f2f8fd',
    header: '#e1effa',
    footer: '#dfeef9',
    strip: '#e2effa',
    card: '#f9fcff',
    border: '#c5ddf2',
    accent: '#0369a1',
    sidebar: 'linear-gradient(to bottom, #16304b, #0d1e30)',
    leatherHeader: 'linear-gradient(to bottom, #1e3a5f, #142842)',
  },
  rose: {
    paper: '#fdf4f6',
    header: '#f8e3e8',
    footer: '#f6dfe5',
    strip: '#f7e4e9',
    card: '#fff9fa',
    border: '#ecc9d2',
    accent: '#be123c',
    sidebar: 'linear-gradient(to bottom, #4a1c28, #2e1018)',
    leatherHeader: 'linear-gradient(to bottom, #5b1f2f, #3f1420)',
  },
  lavender: {
    paper: '#f6f4fd',
    header: '#eae4fa',
    footer: '#e7e0f8',
    strip: '#ebe5fa',
    card: '#fbfaff',
    border: '#d6ccf0',
    accent: '#6d28d9',
    sidebar: 'linear-gradient(to bottom, #2e204f, #1c1333)',
    leatherHeader: 'linear-gradient(to bottom, #3b2667, #271947)',
  },
};

const DARK_TINTS: Record<
  ThemeColorId,
  {
    paper: string;
    header: string;
    footer: string;
    strip: string;
    card: string;
    border: string;
    accent: string;
    sidebar: string;
  }
> = {
  default: {
    paper: '#141416',
    header: '#1c1c1f',
    footer: '#1a1a1d',
    strip: '#18181b',
    card: '#222226',
    border: '#2c2c31',
    accent: '#fbbf24',
    sidebar: 'linear-gradient(to bottom, #1c1c1f, #111113)',
  },
  amber: {
    paper: '#171410',
    header: '#211c15',
    footer: '#1d1812',
    strip: '#1c1711',
    card: '#272017',
    border: '#362c1e',
    accent: '#f59e0b',
    sidebar: 'linear-gradient(to bottom, #261e14, #14100a)',
  },
  sage: {
    paper: '#101815',
    header: '#16231e',
    footer: '#14201b',
    strip: '#131e19',
    card: '#1b2b24',
    border: '#253b32',
    accent: '#34d399',
    sidebar: 'linear-gradient(to bottom, #162620, #0d1713)',
  },
  sky: {
    paper: '#0f172a',
    header: '#18243a',
    footer: '#152035',
    strip: '#141f33',
    card: '#1e2c45',
    border: '#2a3c5c',
    accent: '#38bdf8',
    sidebar: 'linear-gradient(to bottom, #17253d, #0d1626)',
  },
  rose: {
    paper: '#191215',
    header: '#251a1f',
    footer: '#21171b',
    strip: '#20161a',
    card: '#2c1e24',
    border: '#3d2932',
    accent: '#fb7185',
    sidebar: 'linear-gradient(to bottom, #291a20, #170e12)',
  },
  lavender: {
    paper: '#151320',
    header: '#1f1c30',
    footer: '#1c192b',
    strip: '#1b1829',
    card: '#26223a',
    border: '#35304f',
    accent: '#a78bfa',
    sidebar: 'linear-gradient(to bottom, #231e36, #131020)',
  },
};

export function resolveTheme(style: ThemeStyleId, color: ThemeColorId): ResolvedTheme {
  if (style === 'notepad') {
    const tint = LIGHT_TINTS[color];
    const isClassic = color === 'default';
    return {
      style,
      color,
      isDark: false,
      showLines: true,
      showMarginRule: true,
      fontFamily: "'Patrick Hand', cursive, sans-serif",
      headerBg: tint.leatherHeader,
      headerText: '#faf3e0',
      headerMuted: 'rgba(250, 243, 224, 0.72)',
      headerBorder: 'rgba(0, 0, 0, 0.35)',
      overlayBg: isClassic ? '#34180d' : tint.accent,
      overlaySymbol: '#faf3e0',
      paperBg: isClassic ? '#fbf5cd' : tint.paper,
      paperText: '#1c1917',
      paperPlaceholder: '#a8a29e',
      lineColor: 'rgba(148, 163, 184, 0.32)',
      marginRuleColor: 'rgba(248, 113, 113, 0.35)',
      dateAccent: isClassic ? '#991b1b' : tint.accent,
      dateMuted: isClassic ? 'rgba(133, 77, 14, 0.8)' : 'rgba(68, 64, 60, 0.7)',
      borderSubtle: isClassic ? 'rgba(229, 220, 171, 0.85)' : tint.border,
      footerBg: isClassic ? '#f5ecc0' : tint.footer,
      footerIcon: isClassic ? '#6e3b26' : '#44403c',
      stripBg: isClassic ? 'rgba(245, 236, 192, 0.92)' : tint.strip,
      stripCardBg: isClassic ? 'rgba(251, 245, 205, 0.94)' : tint.card,
      stripBorder: isClassic ? '#e2d69b' : tint.border,
      stripText: '#2b170e',
      stripMuted: 'rgba(110, 59, 38, 0.8)',
      sidebarBg: isClassic ? 'linear-gradient(to bottom, #452315, #34180c, #240f06)' : tint.sidebar,
      sidebarText: '#faf3e0',
      accentBg: isClassic ? '#452315' : tint.accent,
      accentText: '#ffffff',
    };
  }

  if (style === 'clean') {
    const tint = LIGHT_TINTS[color];
    return {
      style,
      color,
      isDark: false,
      showLines: false,
      showMarginRule: false,
      fontFamily: "'Plus Jakarta Sans', system-ui, -apple-system, sans-serif",
      headerBg: tint.header,
      headerText: '#18181b',
      headerMuted: '#71717a',
      headerBorder: tint.border,
      overlayBg: tint.header,
      overlaySymbol: '#18181b',
      paperBg: tint.paper,
      paperText: '#18181b',
      paperPlaceholder: '#a1a1aa',
      lineColor: 'transparent',
      marginRuleColor: 'transparent',
      dateAccent: tint.accent,
      dateMuted: '#71717a',
      borderSubtle: tint.border,
      footerBg: tint.footer,
      footerIcon: '#3f3f46',
      stripBg: tint.strip,
      stripCardBg: tint.card,
      stripBorder: tint.border,
      stripText: '#18181b',
      stripMuted: '#71717a',
      sidebarBg: tint.sidebar,
      sidebarText: '#fafaf9',
      accentBg: tint.accent,
      accentText: '#ffffff',
    };
  }

  if (style === 'sepia') {
    const tint = LIGHT_TINTS[color];
    const isClassic = color === 'default';
    return {
      style,
      color,
      isDark: false,
      showLines: false,
      showMarginRule: false,
      fontFamily: "'Plus Jakarta Sans', Georgia, serif",
      headerBg: isClassic ? '#e9dec3' : tint.header,
      headerText: '#3b2f22',
      headerMuted: '#78654e',
      headerBorder: isClassic ? '#d9cbb0' : tint.border,
      overlayBg: isClassic ? '#e9dec3' : tint.header,
      overlaySymbol: '#3b2f22',
      paperBg: isClassic ? '#f5eedc' : tint.paper,
      paperText: '#2c241b',
      paperPlaceholder: '#9c8b75',
      lineColor: 'transparent',
      marginRuleColor: 'transparent',
      dateAccent: isClassic ? '#92400e' : tint.accent,
      dateMuted: '#78654e',
      borderSubtle: isClassic ? '#dfd3ba' : tint.border,
      footerBg: isClassic ? '#ede3ca' : tint.footer,
      footerIcon: '#574734',
      stripBg: isClassic ? '#ede3ca' : tint.strip,
      stripCardBg: isClassic ? '#f7f1e3' : tint.card,
      stripBorder: isClassic ? '#d9cbb0' : tint.border,
      stripText: '#2c241b',
      stripMuted: '#78654e',
      sidebarBg: isClassic ? 'linear-gradient(to bottom, #3b2f22, #261d14)' : tint.sidebar,
      sidebarText: '#f5eedc',
      accentBg: isClassic ? '#78350f' : tint.accent,
      accentText: '#ffffff',
    };
  }

  // Dark ('dark' | 'slate')
  const effectiveColor: ThemeColorId = style === 'slate' && color === 'default' ? 'sky' : color;
  const tint = DARK_TINTS[effectiveColor];
  return {
    style,
    color,
    isDark: true,
    showLines: false,
    showMarginRule: false,
    fontFamily: "'Plus Jakarta Sans', system-ui, -apple-system, sans-serif",
    headerBg: tint.header,
    headerText: '#f4f4f5',
    headerMuted: '#a1a1aa',
    headerBorder: tint.border,
    overlayBg: tint.header,
    overlaySymbol: '#f4f4f5',
    paperBg: tint.paper,
    paperText: '#f4f4f5',
    paperPlaceholder: '#52525b',
    lineColor: 'transparent',
    marginRuleColor: 'transparent',
    dateAccent: tint.accent,
    dateMuted: '#a1a1aa',
    borderSubtle: tint.border,
    footerBg: tint.footer,
    footerIcon: '#d4d4d8',
    stripBg: tint.strip,
    stripCardBg: tint.card,
    stripBorder: tint.border,
    stripText: '#f4f4f5',
    stripMuted: '#a1a1aa',
    sidebarBg: tint.sidebar,
    sidebarText: '#f4f4f5',
    accentBg: tint.accent,
    accentText: '#141416',
  };
}

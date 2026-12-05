/** Colour themes; night mode is separate (data-theme). server/palette.test.mjs checks that every id but 'neutral' is in public/theme.js and tokens.css. */
export const PALETTES = [
  { id: 'neutral', label: 'Neutral' },
  { id: 'nguyenlnp', label: 'nguyenlnp' },
] as const;
export type Palette = (typeof PALETTES)[number]['id'];

export function currentPalette(): Palette {
  return PALETTES.find((p) => p.id === document.documentElement.dataset.palette)?.id ?? 'neutral';
}

export function setPalette(p: Palette): void {
  if (p === 'neutral') delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = p;
  localStorage.setItem('pc-palette', p);
}

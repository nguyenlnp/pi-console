// apply the saved theme before first paint (a file, not an inline script, so the page can forbid inline scripts)
try {
  if (localStorage.getItem('pc-theme') === 'dark') document.documentElement.dataset.theme = 'dark';
  const palette = localStorage.getItem('pc-palette');
  if (['nguyenlnp'].includes(palette)) document.documentElement.dataset.palette = palette;
} catch {}

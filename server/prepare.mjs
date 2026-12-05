// Run by the desktop app before it opens its log in a data folder that does not exist yet: a folder the server makes
// is private to this user from the start, one the app made would only get its parent folder's permissions.
try {
  const { loadToken } = await import('./auth.mjs');
  loadToken();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

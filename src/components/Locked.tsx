/** Shown when this page has no access token, or the server refused it. */
export function Locked() {
  return (
    <div className="page">
      <div className="page-inner">
        <div className="page-head">
          <h1 className="display">Pi Console needs its access link</h1>
          <p>
            The console only answers pages that carry its access token, so other programs on this computer cannot drive
            it. Open Pi Console from the desktop app, or run <span className="mono">npm run link</span> in the Pi Console
            folder and open the link it prints.
          </p>
        </div>
      </div>
    </div>
  );
}

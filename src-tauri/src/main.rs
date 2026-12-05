// Pi Console desktop shell.
// The UI and the Pi process manager live in the Node server (server/serve.mjs, 127.0.0.1:5186 or PI_CONSOLE_PORT),
// so the same app also works in a browser.
// This shell only makes sure that server runs, shows it in a native window, and stops it on quit.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread::sleep;
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

const DEFAULT_PORT: u16 = 5186;

struct ServerChild(Mutex<Option<Child>>);

fn env_var(name: &str) -> Option<String> {
    std::env::var_os(name).map(|v| v.to_string_lossy().into_owned()).filter(|v| !v.is_empty())
}

/// Same rule as consolePort in server/util.mjs: PI_CONSOLE_PORT if set, else 5186; anything else is refused.
fn parse_port(value: Option<&str>) -> Result<u16, String> {
    let Some(v) = value else { return Ok(DEFAULT_PORT) };
    v.bytes()
        .all(|b| b.is_ascii_digit())
        .then(|| v.parse::<u16>().ok())
        .flatten()
        .filter(|p| *p > 0)
        .ok_or_else(|| format!("PI_CONSOLE_PORT must be a port number (1-65535), not \"{v}\"."))
}

/// The port the server runs on. `check_config` has refused a bad PI_CONSOLE_PORT before any of this runs.
fn port() -> u16 {
    parse_port(env_var("PI_CONSOLE_PORT").as_deref()).unwrap_or(DEFAULT_PORT)
}

fn addr() -> SocketAddr {
    ([127, 0, 0, 1], port()).into()
}

fn server_up() -> bool {
    TcpStream::connect_timeout(&addr(), Duration::from_millis(400)).is_ok()
}

/// Folder holding server/ and dist/: PI_CONSOLE_DIR; else, in a debug build, the source folder; else the source
/// folder named at build time by PI_CONSOLE_SOURCE_DIR (opt-in, for a release exe that follows the working copy);
/// else the copy bundled with the installer. A release build never runs code from a path it was not told about.
fn app_dir(app: &tauri::App) -> Result<PathBuf, String> {
    if let Ok(d) = std::env::var("PI_CONSOLE_DIR") {
        return Ok(PathBuf::from(d));
    }
    if cfg!(debug_assertions) {
        let built = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        return Ok(built.parent().map(|p| p.to_path_buf()).unwrap_or(built));
    }
    if let Some(src) = option_env!("PI_CONSOLE_SOURCE_DIR") {
        let src = PathBuf::from(src);
        if src.join("server").join("serve.mjs").exists() {
            return Ok(src);
        }
    }
    let res = app.path().resource_dir().map_err(|e| format!("no resource folder: {e}"))?;
    if res.join("server").join("serve.mjs").exists() {
        Ok(res)
    } else {
        Err(format!("the server is missing from {}", res.display()))
    }
}

/// Same rule as defaultDataDir in server/util.mjs: PI_CONSOLE_DATA, else the per-user data folder of the OS
/// (Windows %LOCALAPPDATA%, macOS ~/Library/Application Support, Linux $XDG_DATA_HOME or ~/.local/share) plus
/// pi-console. Only absolute paths, since this shell and the server it starts run in different folders; and never a
/// fallback to a shared folder such as the temp dir, where another user could plant a token.
fn data_dir_from(get: impl Fn(&str) -> Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(d) = get("PI_CONSOLE_DATA") {
        return if d.is_absolute() { Ok(d) } else { Err(format!("PI_CONSOLE_DATA must be an absolute path, not \"{}\".", d.display())) };
    }
    let absolute = |name: &str| get(name).filter(|p| p.is_absolute());
    // like Node's os.homedir(): USERPROFILE on Windows, HOME elsewhere
    let home = || {
        absolute(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .ok_or_else(|| "No home folder was found. Set PI_CONSOLE_DATA to the folder Pi Console should keep its data in.".to_string())
    };
    let base = if cfg!(windows) {
        match absolute("LOCALAPPDATA") {
            Some(d) => d,
            None => home()?.join("AppData").join("Local"),
        }
    } else if cfg!(target_os = "macos") {
        home()?.join("Library").join("Application Support")
    } else {
        match absolute("XDG_DATA_HOME") {
            Some(d) => d,
            None => home()?.join(".local").join("share"),
        }
    };
    Ok(base.join("pi-console"))
}

/// Path variables are read as they are (no lossy conversion), so this shell and Node name the same folder.
fn env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// None only when `check_config` would refuse to start.
fn data_dir() -> Option<PathBuf> {
    data_dir_from(env_path).ok()
}

/// Settings the shell cannot work without, checked before it touches the port or the data folder.
fn check_config() -> Result<(), String> {
    parse_port(env_var("PI_CONSOLE_PORT").as_deref())?;
    data_dir_from(env_path)?;
    Ok(())
}

fn log_dir() -> Option<PathBuf> {
    data_dir().map(|d| d.join("logs"))
}

/// The access token the server writes on its first start (64 hex characters).
fn read_token() -> Option<String> {
    let file = data_dir()?.join("token");
    let started = Instant::now();
    let t = loop {
        match fs::read_to_string(&file) {
            // ERROR_SHARING_VIOLATION: a server is checking the file, which it keeps locked for under a second
            Err(e) if e.raw_os_error() == Some(32) && started.elapsed() < Duration::from_secs(5) => sleep(Duration::from_millis(100)),
            r => break r.ok()?,
        }
    };
    let t = t.trim().to_string();
    (t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())).then_some(t)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> String {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let ipad: Vec<u8> = k.iter().map(|b| b ^ 0x36).collect();
    let opad: Vec<u8> = k.iter().map(|b| b ^ 0x5c).collect();
    let inner = Sha256::new().chain_update(&ipad).chain_update(msg).finalize();
    hex(&Sha256::new().chain_update(&opad).chain_update(inner).finalize())
}

/// True only when the server on the port proves it knows our token: it answers HMAC(token, fresh nonce).
/// Whatever else may answer on our port never gets the token or the window.
fn server_is_ours(token: &str) -> bool {
    let mut nonce = [0u8; 32];
    if getrandom::fill(&mut nonce).is_err() {
        return false;
    }
    let nonce = hex(&nonce);
    let port = port();
    // the port is part of the message, so a squatter on our port cannot relay the check to our server on another port
    let expected = format!("\"proof\":\"{}\"", hmac_sha256(token.as_bytes(), format!("{nonce}:{port}").as_bytes()));
    http("GET", &format!("/api/handshake?nonce={nonce}"), "", None)
        .map(|r| r.starts_with("HTTP/1.1 200") && r.contains(&expected))
        .unwrap_or(false)
}

/// The PATH of the user's login shell. Apps opened from the Finder or a desktop menu start with a short system PATH,
/// without the folders where node and pi are usually installed (Homebrew, nvm, ~/.local/bin).
fn login_shell_path() -> Option<String> {
    const MARK: &str = "__PI_CONSOLE_PATH__";
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/'))?;
    // printenv, not "$PATH": fish joins its PATH with spaces
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("printf %s {MARK}; /usr/bin/env printenv PATH; printf %s {MARK}")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // read on a thread: a profile that waits for input, or starts a background job that keeps the output open,
    // must not hold up the app
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        // stop at the closing mark, not at the end of the output, which a background job can hold open
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
            if String::from_utf8_lossy(&out).matches(MARK).count() >= 2 {
                break;
            }
        }
        let _ = tx.send(String::from_utf8_lossy(&out).into_owned());
    });
    let out = rx.recv_timeout(Duration::from_secs(5)).ok();
    let _ = child.kill();
    let _ = child.wait();
    path_between_marks(&out?, MARK)
}

/// What a profile prints around the marks (greetings, motd) is ignored.
fn path_between_marks(out: &str, mark: &str) -> Option<String> {
    let rest = &out[out.find(mark)? + mark.len()..];
    let path = rest[..rest.find(mark)?].trim();
    (!path.is_empty()).then(|| path.to_string())
}

/// The server makes a new data folder private to this user, so a missing one is made by the server (server/prepare.mjs)
/// before this shell opens its log there: a folder made here would only get its parent folder's permissions.
fn prepare_data_dir(dir: &Path, data: &Path) -> Result<(), String> {
    if data.exists() {
        return Ok(());
    }
    let out = node_command(dir, "server/prepare.mjs")
        .env("PI_CONSOLE_DATA", data)
        .stdout(Stdio::null())
        .output()
        .map_err(|e| format!("could not start node: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(format!("could not make the data folder {}: {}", data.display(), String::from_utf8_lossy(&out.stderr).trim()))
}

/// The server's log (stdout, stderr) in the data folder, which the server has made first if it was missing.
fn open_log(dir: &Path, data: &Path) -> Result<(fs::File, fs::File), String> {
    prepare_data_dir(dir, data)?;
    let log = data.join("logs").join("server.log");
    let open = || -> std::io::Result<(fs::File, fs::File)> {
        fs::create_dir_all(data.join("logs"))?;
        let out = OpenOptions::new().create(true).append(true).open(&log)?;
        let err = out.try_clone()?;
        Ok((out, err))
    };
    open().map_err(|e| format!("could not open {}: {e}", log.display()))
}

fn start_server(dir: PathBuf) -> Result<Child, String> {
    let (out, err) = open_log(&dir, &data_dir().ok_or("no data folder")?)?;
    node_command(&dir, "server/serve.mjs").stdout(out).stderr(err).spawn().map_err(|e| format!("could not start node: {e}"))
}

/// `node <script>` in the app's folder, without a console window, and on macOS and Linux with the login shell's PATH.
fn node_command(dir: &Path, script: &str) -> Command {
    let mut cmd = Command::new("node");
    cmd.arg(script).current_dir(dir).stdin(Stdio::null());
    if cfg!(not(windows)) {
        if let Some(login) = login_shell_path() {
            // also the PATH that finds node itself: Command looks the program up in the PATH set here
            let current = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", if current.is_empty() { login } else { format!("{login}:{current}") });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Minimal HTTP call to our own loopback server (no extra crates needed).
/// The token is sent only to a server that has passed `server_is_ours`.
fn http(method: &str, path: &str, body: &str, token: Option<&str>) -> Option<String> {
    let mut s = TcpStream::connect_timeout(&addr(), Duration::from_millis(600)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(3))).ok()?;
    let auth = token.map(|t| format!("X-Pi-Console-Token: {t}\r\n")).unwrap_or_default();
    let port = port();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Pi-Console: 1\r\n{auth}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).ok()?;
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    Some(out)
}

/// True when a Pi session is mid-run; closing the server then would cut its work off.
fn sessions_working(token: Option<&str>) -> bool {
    http("GET", "/api/live", "", token)
        .map(|r| r.contains("\"status\":\"streaming\"") || r.contains("\"status\":\"compacting\""))
        .unwrap_or(false)
}

/// A server left running from before an update (no codeStamp) or whose code changed on disk (stale).
fn server_outdated(token: Option<&str>) -> bool {
    match http("GET", "/api/info", "", token) {
        Some(r) => !r.contains("\"codeStamp\"") || r.contains("\"stale\":true"),
        None => false,
    }
}

/// A Pi Console from before access tokens: it answers /api/info without one and has no handshake.
/// It is asked to stop (no token is sent to it) so a current server can take the port.
fn legacy_server() -> bool {
    http("GET", "/api/info", "", None).map(|r| r.starts_with("HTTP/1.1 200") && r.contains("\"piAgentDir\"")).unwrap_or(false)
}

/// Replace an outdated server that is not busy: ask it to stop, wait for the port to free up.
fn retire_outdated_server(token: Option<&str>) -> bool {
    if !server_outdated(token) || sessions_working(token) {
        return false;
    }
    let _ = http("POST", "/api/shutdown", "{}", token);
    let t = Instant::now();
    while server_up() && t.elapsed() < Duration::from_secs(8) {
        sleep(Duration::from_millis(150));
    }
    !server_up()
}

/// A window that only explains what went wrong (no server, no token involved).
fn error_page(msg: &str) -> tauri::Url {
    let enc: String = msg
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b == b' ' || b == b'.' || b == b',' { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect();
    format!("data:text/plain;charset=utf-8,{}", enc.replace(' ', "%20")).parse().expect("valid data url")
}

/// Make sure our server runs and return the URL that opens it with the access token.
fn connect(app: &tauri::App) -> Result<(Option<Child>, tauri::Url), String> {
    check_config()?;
    let port = port();
    if server_up() {
        match read_token() {
            Some(t) if server_is_ours(&t) => {
                retire_outdated_server(Some(&t));
            }
            _ if legacy_server() => {
                // a server from before access tokens can never pass the check, so it goes whenever it is idle
                if !sessions_working(None) {
                    let _ = http("POST", "/api/shutdown", "{}", None);
                    let t = Instant::now();
                    while server_up() && t.elapsed() < Duration::from_secs(8) {
                        sleep(Duration::from_millis(150));
                    }
                }
            }
            _ => {}
        }
    }
    let child = if server_up() { None } else { Some(start_server(app_dir(app)?)?) };
    let started = Instant::now();
    while !server_up() && started.elapsed() < Duration::from_secs(25) {
        sleep(Duration::from_millis(120));
    }
    let token = read_token().ok_or("the server did not write its access token")?;
    if !server_is_ours(&token) {
        return Err(format!("Port {port} is taken by a program that is not this user's Pi Console. Close it and start Pi Console again."));
    }
    let url = format!("http://127.0.0.1:{port}/#token={token}").parse().map_err(|e| format!("{e}"))?;
    Ok((child, url))
}

fn main() {
    let app = tauri::Builder::default()
        .setup(|app| {
            let (child, url) = match connect(app) {
                Ok(ok) => ok,
                Err(msg) => {
                    let log = log_dir().map(|d| format!(" Server log: {}", d.join("server.log").display())).unwrap_or_default();
                    (None, error_page(&format!("Pi Console could not start. {msg}{log}")))
                }
            };
            app.manage(ServerChild(Mutex::new(child)));
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Pi Console")
                .inner_size(1440.0, 900.0)
                .min_inner_size(900.0, 600.0)
                // Tauri's native file-drop handler swallows HTML5 drag and drop on Windows (WebView2),
                // which is how sessions are dragged onto groups. The console takes no file drops.
                .disable_drag_drop_handler()
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Pi Console");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            let state = handle.state::<ServerChild>();
            let mut guard = state.0.lock().unwrap();
            if let Some(mut child) = guard.take() {
                let token = read_token();
                if sessions_working(token.as_deref()) {
                    // leave the server running: the sessions finish, and the next launch reconnects to them
                    return;
                }
                let _ = http("POST", "/api/shutdown", "{}", token.as_deref());
                let t = Instant::now();
                while t.elapsed() < Duration::from_secs(4) {
                    if let Ok(Some(_)) = child.try_wait() {
                        return;
                    }
                    sleep(Duration::from_millis(100));
                }
                let _ = child.kill();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{data_dir_from, hmac_sha256, parse_port, path_between_marks, open_log, DEFAULT_PORT};
    use std::collections::HashMap;
    use std::path::PathBuf;

    #[test]
    fn login_path_ignores_what_the_profile_prints() {
        let m = "__M__";
        assert_eq!(path_between_marks("Welcome!
__M__/opt/homebrew/bin:/usr/bin__M__", m).as_deref(), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(path_between_marks("__M__/a:/b
__M__", m).as_deref(), Some("/a:/b"), "printenv ends with a newline");
        assert_eq!(path_between_marks("no marks here", m), None);
        assert_eq!(path_between_marks("__M____M__", m), None);
        assert_eq!(path_between_marks("__M__/usr/bin", m), None);
    }

    #[test]
    fn port_setting_matches_the_server() {
        assert_eq!(parse_port(None), Ok(DEFAULT_PORT));
        assert_eq!(parse_port(Some("5199")), Ok(5199));
        for bad in ["0", "65536", "abc", "+5186", " 5186", "51.86", "-1"] {
            assert!(parse_port(Some(bad)).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn data_dir_follows_the_environment() {
        let env = |pairs: &[(&str, &str)]| {
            let m: HashMap<String, PathBuf> = pairs.iter().map(|(k, v)| (k.to_string(), PathBuf::from(v))).collect();
            move |k: &str| m.get(k).cloned()
        };
        let root = if cfg!(windows) { "C:\\r" } else { "/r" };
        let h = PathBuf::from(root).join("h");
        let d = PathBuf::from(root).join("d");
        let (h_s, d_s) = (h.to_str().unwrap(), d.to_str().unwrap());
        assert_eq!(data_dir_from(env(&[("PI_CONSOLE_DATA", d_s)])), Ok(d.clone()));
        assert!(data_dir_from(env(&[("PI_CONSOLE_DATA", "data")])).unwrap_err().contains("absolute path"));
        assert!(data_dir_from(env(&[])).is_err());
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        assert!(data_dir_from(env(&[(home, "rel")])).is_err());
        let expected = if cfg!(windows) {
            h.join("AppData").join("Local")
        } else if cfg!(target_os = "macos") {
            h.join("Library").join("Application Support")
        } else {
            h.join(".local").join("share")
        };
        assert_eq!(data_dir_from(env(&[(home, h_s)])), Ok(expected.join("pi-console")));
        let os_var = if cfg!(windows) { "LOCALAPPDATA" } else { "XDG_DATA_HOME" };
        if !cfg!(target_os = "macos") {
            assert_eq!(data_dir_from(env(&[(home, h_s), (os_var, d_s)])), Ok(d.join("pi-console")));
            // a relative OS folder is skipped, as Node does
            assert_eq!(data_dir_from(env(&[(home, h_s), (os_var, "rel")])), Ok(expected.join("pi-console")));
        }
    }

    #[test]
    fn hmac_matches_rfc4231_case_2() {
        assert_eq!(
            hmac_sha256(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn hmac_matches_node_for_a_hex_token() {
        // node -e "console.log(require('crypto').createHmac('sha256','ab'.repeat(32)).update('00'.repeat(16)).digest('hex'))"
        assert_eq!(hmac_sha256("ab".repeat(32).as_bytes(), "00".repeat(16).as_bytes()), NODE_VECTOR);
    }

    const NODE_VECTOR: &str = "8f222ecba5415cf9ec51faff5e0e2522559be632981624be3c9ef67e59434ded";

    /// The shell opens its log inside the data folder, so a missing folder must be made (private) by the server first.
    /// Needs node on PATH, as the app does.
    #[test]
    fn a_missing_data_folder_is_made_private_before_the_log_goes_in() {
        let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let root = std::env::temp_dir().join(format!("pi-console-prepare-{}", std::process::id()));
        let data = root.join("data");
        drop(open_log(&repo, &data).expect("the log opens"));
        assert!(data.join("logs").join("server.log").is_file());
        assert!(data.join("token").is_file(), "the data folder was made by the server (server/prepare.mjs), with its token");
        let why = "the data folder must be made private by prepare_data_dir before logs/ is created";
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&data).unwrap().permissions().mode() & 0o777, 0o700, "{why}");
        }
        #[cfg(windows)]
        {
            let acl = std::process::Command::new("icacls").arg(&data).output().unwrap();
            let acl = String::from_utf8_lossy(&acl.stdout);
            assert!(!acl.contains("(I)"), "{why}:\n{acl}");
        }
        drop(open_log(&repo, &data).expect("an existing folder is used as it is"));
        let _ = std::fs::remove_dir_all(&root);
    }
}

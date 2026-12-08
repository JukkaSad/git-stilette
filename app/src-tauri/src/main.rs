// Git Stilette desktop shell: a small window over the `stilette` CLI, which does the work
// (worktree stepping, diffs, the structure graph, opening the editor).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

/// The bundled CLI (`stilette.cjs` in the app's resources), set at startup.
static RESOURCE_CLI: OnceLock<Option<PathBuf>> = OnceLock::new();

/// The CLI script: $STILETTE_CLI, else the one bundled with the app, else the source tree's
/// (development builds).
fn cli() -> PathBuf {
    if let Ok(p) = std::env::var("STILETTE_CLI") {
        return p.into();
    }
    if let Some(Some(p)) = RESOURCE_CLI.get() {
        if p.exists() {
            return p.clone();
        }
    }
    PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/cli/dist/stilette.cjs"))
}

/// PATH as the user's login shell sets it. An app opened from Finder gets a bare PATH, without
/// Homebrew, nvm or the editors' launchers; the CLI needs node, git and those launchers.
fn user_path() -> &'static Option<String> {
    static PATH: OnceLock<Option<String>> = OnceLock::new();
    PATH.get_or_init(|| if cfg!(windows) { None } else { login_shell_path() })
}

const MARK: &str = "__STILETTE__";

/// How long the login shell may take to print its PATH. Startup files can block without a
/// terminal (tmux auto-attach, passphrase prompts, network calls); past this the app's own PATH
/// is used rather than freezing every request behind this probe.
const SHELL_TIMEOUT: Duration = Duration::from_secs(5);

fn login_shell_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    // Interactive too, so nvm-style setups in .zshrc/.bashrc count; markers skip any banner.
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("printf '{MARK}%s{MARK}' \"$PATH\"")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    // Read until both markers are in: something the startup files left running in the
    // background may keep the pipe open after the shell itself is done.
    std::thread::spawn(move || {
        let mut text = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            match stdout.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => text.extend_from_slice(&buf[..n]),
            }
            if marked(&String::from_utf8_lossy(&text)).is_some() {
                break;
            }
        }
        let _ = tx.send(String::from_utf8_lossy(&text).into_owned());
    });
    let text = rx.recv_timeout(SHELL_TIMEOUT).ok();
    let _ = child.kill();
    let _ = child.wait();
    marked(&text?).map(String::from)
}

/// The text between the first two markers.
fn marked(text: &str) -> Option<&str> {
    let start = text.find(MARK)? + MARK.len();
    let end = start + text[start..].find(MARK)?;
    Some(&text[start..end])
}

/// PATH for the CLI: the login shell's, then the app's own.
fn child_path() -> String {
    let own = std::env::var("PATH").unwrap_or_default();
    match user_path() {
        Some(p) if !p.is_empty() => format!("{p}:{own}"),
        _ => own,
    }
}

/// Node.js: $STILETTE_NODE, the one captured by `npm run app` (development builds only), else
/// the first `node` on the user's PATH.
fn node() -> PathBuf {
    if let Ok(p) = std::env::var("STILETTE_NODE") {
        if !p.is_empty() {
            return p.into();
        }
    }
    #[cfg(debug_assertions)]
    if let Some(p) = option_env!("STILETTE_NODE").filter(|s| !s.is_empty()) {
        return p.into();
    }
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    let sep = if cfg!(windows) { ';' } else { ':' };
    child_path()
        .split(sep)
        .filter(|d| !d.is_empty())
        .map(|d| Path::new(d).join(exe))
        .find(|p| p.is_file())
        .unwrap_or_else(|| exe.into())
}

/// `node <cli> --repo <repo> <args…>`, with the user's PATH and, on Windows, no console window.
fn stilette_command(repo: &str, args: &[String]) -> Command {
    let mut cmd = Command::new(node());
    cmd.arg(cli()).arg("--repo").arg(repo).args(args).env("PATH", child_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn node_missing(e: std::io::Error) -> String {
    format!("Git Stilette needs Node.js 20 or newer, and could not run it ({}): {e}. Install it from https://nodejs.org", node().display())
}

/// Run `stilette --repo <repo> <args…>` and return its stdout, or its stderr as the error.
#[tauri::command]
async fn stilette(repo: String, args: Vec<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let out = stilette_command(&repo, &args).output().map_err(node_missing)?;
        if out.status.success() {
            Ok(String::from_utf8_lossy(&out.stdout).into_owned())
        } else {
            let err = String::from_utf8_lossy(&out.stderr);
            Err(err.trim().trim_start_matches("stilette: ").to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A running `stilette serve` for one repository: the code viewer's language service.
struct Server {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl Server {
    fn start(repo: &str) -> Result<Server, String> {
        let mut child = stilette_command(repo, &["serve".to_string()])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(node_missing)?;
        let stdin = child.stdin.take().ok_or("no stdin")?;
        let stdout = BufReader::new(child.stdout.take().ok_or("no stdout")?);
        Ok(Server { child, stdin, stdout })
    }

    /// Send one JSON request line and read the answer line.
    fn ask(&mut self, request: &str) -> Result<String, String> {
        writeln!(self.stdin, "{request}").map_err(|e| e.to_string())?;
        self.stdin.flush().map_err(|e| e.to_string())?;
        let mut line = String::new();
        match self.stdout.read_line(&mut line) {
            Ok(0) => Err("the code server stopped".into()),
            Ok(_) => Ok(line),
            Err(e) => Err(e.to_string()),
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
struct Servers(Arc<Mutex<HashMap<String, Server>>>);

/// Ask the repository's code server (started on first use, restarted once if it died).
/// `request` is a JSON line: {"id", "method", "params"}; the answer is the server's JSON line.
#[tauri::command]
async fn code(state: tauri::State<'_, Servers>, repo: String, request: String) -> Result<String, String> {
    let servers = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let mut map = servers.lock().map_err(|e| e.to_string())?;
        for attempt in 0..2 {
            if !map.contains_key(&repo) {
                map.insert(repo.clone(), Server::start(&repo)?);
            }
            match map.get_mut(&repo).unwrap().ask(&request) {
                Ok(answer) => return Ok(answer),
                Err(e) if attempt == 1 => return Err(e),
                Err(_) => { map.remove(&repo); }
            }
        }
        unreachable!()
    })
    .await
    .map_err(|e| e.to_string())?
}

fn main() {
    tauri::Builder::default()
        .manage(Servers::default())
        .setup(|app| {
            use tauri::Manager;
            let bundled = app.path().resource_dir().ok().map(|d| d.join("stilette.cjs"));
            let _ = RESOURCE_CLI.set(bundled);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![stilette, code])
        .build(tauri::generate_context!())
        .expect("error while building Git Stilette")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                if let Ok(mut map) = app.state::<Servers>().0.lock() {
                    map.clear(); // stops the code servers
                }
            }
        });
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    fn fake_shell(dir: &Path, name: &str, body: &str) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    // One test: the cases set $SHELL, which is process-wide.
    #[test]
    fn login_shell_path_skips_banners_and_gives_up_on_a_hung_shell() {
        assert_eq!(marked("banner __STILETTE__/a:/b__STILETTE__ tail"), Some("/a:/b"));
        assert_eq!(marked("__STILETTE__/a"), None);

        let dir = std::env::temp_dir().join(format!("stilette-shell-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        // Prints its PATH, then lingers (like a startup file left waiting): answered at once.
        std::env::set_var("SHELL", fake_shell(&dir, "slow", "echo hello; printf '__STILETTE__/x:/y__STILETTE__'; sleep 30"));
        let t = Instant::now();
        assert_eq!(login_shell_path().as_deref(), Some("/x:/y"));
        assert!(t.elapsed() < Duration::from_secs(3));

        // Never prints: falls back after the timeout instead of hanging.
        std::env::set_var("SHELL", fake_shell(&dir, "hung", "sleep 30"));
        let t = Instant::now();
        assert_eq!(login_shell_path(), None);
        assert!(t.elapsed() < SHELL_TIMEOUT + Duration::from_secs(2));

        std::fs::remove_dir_all(&dir).ok();
    }
}

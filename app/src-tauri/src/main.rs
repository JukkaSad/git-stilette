// Git Stilette desktop shell: a small window over the `stilette` CLI, which does the work
// (worktree stepping, diffs, the structure graph, opening the editor).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::{Arc, Mutex};

/// Node binary captured at build time (`npm run tauri` sets STILETTE_NODE), so the app works
/// when launched from Finder, where nvm's PATH is not available.
fn node() -> String {
    std::env::var("STILETTE_NODE")
        .ok()
        .or_else(|| option_env!("STILETTE_NODE").map(String::from))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "node".into())
}

fn cli() -> String {
    std::env::var("STILETTE_CLI").unwrap_or_else(|_| {
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/cli/dist/index.js").to_string()
    })
}

/// Run `stilette --repo <repo> <args…>` and return its stdout, or its stderr as the error.
#[tauri::command]
async fn stilette(repo: String, args: Vec<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let out = Command::new(node())
            .arg(cli())
            .arg("--repo")
            .arg(&repo)
            .args(&args)
            .output()
            .map_err(|e| format!("could not run node ({}): {e}", node()))?;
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
        let mut child = Command::new(node())
            .arg(cli())
            .arg("--repo")
            .arg(repo)
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| format!("could not run node ({}): {e}", node()))?;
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

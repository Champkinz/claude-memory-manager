// Claude Memory Manager — macOS desktop shell (Tauri v2).
//
// Lifecycle (see SHARED CONTRACT):
//   1. single-instance guard (registered first) — a 2nd launch focuses the window.
//   2. pick a free TCP port (bind 127.0.0.1:0, read the port, drop the listener).
//   3. spawn the "cmm-server" sidecar via tauri-plugin-shell with CMM_PORT + NODE_ENV.
//   4. capture stdout/stderr to a log file.
//   5. TCP health-poll (every 100ms, up to 15s). On timeout, kill + retry with a
//      fresh port, up to 3 spawn attempts, then a native error dialog + exit.
//   6. on healthy, create the "main" WebviewWindow at http://127.0.0.1:<port>/.
//   7. kill the sidecar on window close and on RunEvent::ExitRequested.
//   8. restart the sidecar on *unexpected* termination (same port), max 3 times.
//   9. app menu with "Check for Updates…"; also check silently on startup.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    io::Write as _,
    net::{SocketAddr, TcpListener, TcpStream},
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use tauri::{
    menu::{AboutMetadata, MenuBuilder, SubmenuBuilder},
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tauri_plugin_updater::UpdaterExt;

const SIDECAR_NAME: &str = "cmm-server";
const WINDOW_LABEL: &str = "main";
const APP_TITLE: &str = "Claude Memory Manager";

const HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_INTERVAL: Duration = Duration::from_millis(100);
const MAX_SPAWN_ATTEMPTS: u32 = 3;
const MAX_RESTARTS: u32 = 3;

/// Sidecar lifecycle state, kept in Tauri managed state.
#[derive(Default)]
struct ServerState {
    /// The live sidecar handle. `CommandChild::kill(self)` consumes the value,
    /// so it is stored in an `Option` and `take()`-n out when killing.
    child: Mutex<Option<CommandChild>>,
    /// The port the healthy server is bound to (reused on restart).
    port: Mutex<u16>,
    /// Number of unexpected-termination restarts performed so far.
    restarts: AtomicU32,
    /// Set once the window is up; before this, the boot loop owns retries so the
    /// per-child monitor must NOT also try to restart.
    booted: AtomicBool,
    /// Set when we are intentionally tearing down; suppresses restarts.
    shutting_down: AtomicBool,
}

fn main() {
    tauri::Builder::default()
        // Single-instance MUST be registered first.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(win) = app.get_webview_window(WINDOW_LABEL) {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ServerState::default())
        .setup(|app| {
            build_menu(app.handle())?;

            // Boot the sidecar off the main thread so we don't block the event
            // loop; the window itself is created back on the main thread.
            let boot_handle = app.handle().clone();
            std::thread::spawn(move || start_and_open(boot_handle));

            // Silent startup update check.
            let update_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                check_for_updates(update_handle, false).await;
            });

            Ok(())
        })
        .on_menu_event(|app, event| {
            if event.id().0.as_str() == "check_updates" {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    check_for_updates(handle, true).await;
                });
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                let app = window.app_handle();
                app.state::<ServerState>()
                    .shutting_down
                    .store(true, Ordering::SeqCst);
                kill_server(app);
                // Single-window app: closing the main window quits.
                app.exit(0);
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Claude Memory Manager")
        .run(|app, event| {
            // macOS delivers an Apple-Event quit (Cmd-Q, menu Quit, Dock → Quit) as
            // RunEvent::Exit, NOT ExitRequested — so the sidecar must be killed on
            // BOTH, or a ~68MB Bun process orphans on every quit. Running both is
            // safe: kill_server take()s the child, so a second call is a no-op;
            // shutting_down suppresses the restart monitor during teardown.
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
                app.state::<ServerState>()
                    .shutting_down
                    .store(true, Ordering::SeqCst);
                kill_server(app);
            }
        });
}

/// macOS application menu: App (with "Check for Updates…"), Edit (needed so the
/// MDX editor gets Cut/Copy/Paste/Undo), and Window.
fn build_menu(app: &AppHandle) -> tauri::Result<()> {
    let app_menu = SubmenuBuilder::new(app, APP_TITLE)
        .about(Some(AboutMetadata::default()))
        .separator()
        .text("check_updates", "Check for Updates…")
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .quit()
        .build()?;

    let edit_menu = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;

    let window_menu = SubmenuBuilder::new(app, "Window")
        .minimize()
        .maximize()
        .separator()
        .fullscreen()
        .separator()
        .close_window()
        .build()?;

    let menu = MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()?;

    app.set_menu(menu)?;
    Ok(())
}

/// Boot loop: try up to MAX_SPAWN_ATTEMPTS times, each with a fresh free port.
/// On success, open the window and mark the app booted. On total failure, show a
/// native dialog and exit.
fn start_and_open(app: AppHandle) {
    for attempt in 1..=MAX_SPAWN_ATTEMPTS {
        let port = match pick_free_port() {
            Ok(p) => p,
            Err(e) => {
                log_line(&app, &format!("[boot] free-port failed: {e}"));
                continue;
            }
        };
        log_line(
            &app,
            &format!("[boot] attempt {attempt}/{MAX_SPAWN_ATTEMPTS}: starting server on port {port}"),
        );

        match spawn_server(&app, port) {
            Ok(child) => {
                {
                    let state = app.state::<ServerState>();
                    *state.port.lock().unwrap() = port;
                    *state.child.lock().unwrap() = Some(child);
                }
                if wait_for_health(port) {
                    log_line(&app, &format!("[boot] server healthy on port {port}"));
                    // Mark booted BEFORE opening so the monitor takes over restarts.
                    app.state::<ServerState>().booted.store(true, Ordering::SeqCst);
                    open_main_window(&app, port);
                    return;
                }
                log_line(&app, "[boot] health timeout; killing and retrying");
                kill_server(&app);
            }
            Err(e) => log_line(&app, &format!("[boot] spawn failed: {e}")),
        }
    }

    log_line(&app, "[boot] giving up after all attempts");
    app.dialog()
        .message(
            "Claude Memory Manager could not start its background server after several attempts.\n\nPlease check the log and try again.",
        )
        .title(APP_TITLE)
        .blocking_show();
    app.exit(1);
}

/// Spawn the sidecar and attach an async task that mirrors its output to the log
/// and reacts to termination.
fn spawn_server(app: &AppHandle, port: u16) -> Result<CommandChild, String> {
    let command = app
        .shell()
        .sidecar(SIDECAR_NAME)
        .map_err(|e| format!("sidecar init: {e}"))?
        .env("CMM_PORT", port.to_string())
        .env("NODE_ENV", "production");

    let (mut rx, child) = command.spawn().map_err(|e| format!("spawn: {e}"))?;

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    log_line(&app, &format!("[out] {}", String::from_utf8_lossy(&bytes).trim_end()));
                }
                CommandEvent::Stderr(bytes) => {
                    log_line(&app, &format!("[err] {}", String::from_utf8_lossy(&bytes).trim_end()));
                }
                CommandEvent::Error(err) => {
                    log_line(&app, &format!("[error] {err}"));
                }
                CommandEvent::Terminated(payload) => {
                    log_line(
                        &app,
                        &format!(
                            "[terminated] code={:?} signal={:?}",
                            payload.code, payload.signal
                        ),
                    );
                    // Restart drives a BLOCKING health-poll (up to 15s); run it on a
                    // std::thread so it never stalls a tokio worker.
                    let restart_app = app.clone();
                    std::thread::spawn(move || handle_termination(restart_app));
                    break;
                }
                _ => {}
            }
        }
    });

    Ok(child)
}

/// React to sidecar termination. No-op during intentional shutdown or before the
/// window is up (the boot loop owns retries then). Otherwise restart on the same
/// port, up to MAX_RESTARTS, then error out.
fn handle_termination(app: AppHandle) {
    let state = app.state::<ServerState>();
    if state.shutting_down.load(Ordering::SeqCst) || !state.booted.load(Ordering::SeqCst) {
        return;
    }

    let attempt = state.restarts.fetch_add(1, Ordering::SeqCst) + 1;
    if attempt > MAX_RESTARTS {
        app.dialog()
            .message("The Claude Memory Manager background server stopped unexpectedly and could not be restarted.")
            .title(APP_TITLE)
            .blocking_show();
        app.exit(1);
        return;
    }

    let port = *state.port.lock().unwrap();
    log_line(&app, &format!("[restart] attempt {attempt}/{MAX_RESTARTS} on port {port}"));

    match spawn_server(&app, port) {
        Ok(child) => {
            *state.child.lock().unwrap() = Some(child);
            if wait_for_health(port) {
                log_line(&app, "[restart] server healthy again; reloading window");
                if let Some(win) = app.get_webview_window(WINDOW_LABEL) {
                    let _ = win.eval("window.location.reload()");
                }
            } else {
                // Do NOT recurse here: kill the unhealthy child and return. Its own
                // monitor fires Terminated, which re-enters handle_termination on a
                // fresh std::thread — a single linear restart chain, one attempt per
                // fetch_add, no child ever overwritten without being killed first.
                log_line(&app, "[restart] health check failed; killing and retrying");
                kill_server(&app);
            }
        }
        Err(e) => {
            log_line(&app, &format!("[restart] spawn failed: {e}; escalating"));
            handle_termination(app.clone());
        }
    }
}

/// Create the main window on the main thread (macOS requires window creation on
/// the main thread) pointing at the external localhost server.
fn open_main_window(app: &AppHandle, port: u16) {
    let app = app.clone();
    let inner_app = app.clone();
    let dispatched = app.run_on_main_thread(move || {
        let app = inner_app;
        let url = format!("http://127.0.0.1:{port}/");
        match tauri::Url::parse(&url) {
            Ok(parsed) => {
                let built =
                    WebviewWindowBuilder::new(&app, WINDOW_LABEL, WebviewUrl::External(parsed))
                        .title(APP_TITLE)
                        .inner_size(1200.0, 800.0)
                        .min_inner_size(900.0, 600.0)
                        .build();
                if let Err(e) = built {
                    // Window creation failed after health passed: we'd otherwise run
                    // with a live sidecar, no window, and no recovery. Log the reason,
                    // then exit rather than linger headless. (No dialog here — showing a
                    // modal from inside run_on_main_thread risks main-thread reentrancy.)
                    log_line(&app, &format!("[window] build failed: {e}"));
                    app.exit(1);
                }
            }
            Err(e) => log_line(&app, &format!("[window] invalid url {url}: {e}")),
        }
    });
    if let Err(e) = dispatched {
        // In a bundled .app, stderr is discarded — log to the file instead.
        log_line(&app, &format!("run_on_main_thread failed: {e}"));
    }
}

/// Kill the current sidecar child if any. `CommandChild::kill` consumes the
/// value, so we `take()` it out of managed state.
fn kill_server(app: &AppHandle) {
    let state = app.state::<ServerState>();
    let child = state.child.lock().unwrap().take();
    if let Some(child) = child {
        let _ = child.kill();
    }
}

/// Ask the OS for a free port: bind to :0, read the assigned port, drop the
/// listener so the sidecar can bind it.
fn pick_free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// Poll a TCP connect to 127.0.0.1:<port> every 100ms until it succeeds or the
/// 15s timeout elapses.
fn wait_for_health(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let deadline = Instant::now() + HEALTH_TIMEOUT;
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, HEALTH_INTERVAL).is_ok() {
            return true;
        }
        std::thread::sleep(HEALTH_INTERVAL);
    }
    false
}

/// Append a line to the app log (best-effort).
fn log_line(app: &AppHandle, line: &str) {
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = std::fs::create_dir_all(&dir);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("cmm-server.log"))
        {
            let _ = writeln!(f, "{line}");
        }
    }
}

/// Check GitHub for an update. `notify_when_current` controls whether the
/// "you're up to date" / error dialogs are shown (true for the menu action,
/// false for the silent startup check).
async fn check_for_updates(app: AppHandle, notify_when_current: bool) {
    let updater = match app.updater() {
        Ok(u) => u,
        Err(e) => {
            if notify_when_current {
                app.dialog()
                    .message(format!("Could not initialize the updater: {e}"))
                    .title("Check for Updates")
                    .blocking_show();
            }
            return;
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            let version = update.version.clone();
            match update.download_and_install(|_chunk, _total| {}, || {}).await {
                Ok(()) => {
                    app.dialog()
                        .message(format!(
                            "Version {version} was installed. The app will now restart."
                        ))
                        .title("Update Installed")
                        .blocking_show();
                    app.restart();
                }
                Err(e) => {
                    app.dialog()
                        .message(format!("Failed to install the update: {e}"))
                        .title("Update Failed")
                        .blocking_show();
                }
            }
        }
        Ok(None) => {
            if notify_when_current {
                app.dialog()
                    .message("You're running the latest version.")
                    .title("Check for Updates")
                    .blocking_show();
            }
        }
        Err(e) => {
            if notify_when_current {
                app.dialog()
                    .message(format!("Could not check for updates: {e}"))
                    .title("Check for Updates")
                    .blocking_show();
            }
        }
    }
}

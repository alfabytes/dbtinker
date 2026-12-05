use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::error::AppError;
use crate::types::WorkspaceSnapshot;
use crate::AppState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCloseRequest {
    pub open_transaction_session_ids: Vec<String>,
    pub running_sql_session_ids: Vec<String>,
}

impl AppCloseRequest {
    fn from_state(state: &AppState, lifecycle: &crate::Lifecycle) -> Self {
        let mut running_sql_session_ids: Vec<_> = lifecycle.running_sql.keys().cloned().collect();
        running_sql_session_ids.sort();
        Self {
            // Read transaction flags after acquiring the activity lock. An execution
            // can finish while this is read, but its guard then still appears as running.
            open_transaction_session_ids: state.registry.open_transaction_sessions(),
            running_sql_session_ids,
        }
    }

    fn covered_by(&self, confirmed_session_ids: &[String]) -> bool {
        self.open_transaction_session_ids
            .iter()
            .chain(&self.running_sql_session_ids)
            .all(|session_id| confirmed_session_ids.contains(session_id))
    }
}

#[cfg(target_os = "macos")]
const QUIT_MENU_ITEM: &str = "dbtinker-quit";
#[cfg(target_os = "macos")]
const CLOSE_TAB_MENU_ITEM: &str = "dbtinker-close-tab";
#[cfg(target_os = "macos")]
const CLOSE_WINDOW_MENU_ITEM: &str = "dbtinker-close-window";

#[cfg(target_os = "macos")]
pub(crate) fn guarded_macos_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind, WINDOW_SUBMENU_ID};

    let menu = Menu::default(app)?;
    let items = menu.items()?;
    let app_menu = items
        .first()
        .and_then(MenuItemKind::as_submenu)
        .ok_or_else(|| std::io::Error::other("The default application menu is missing"))?;
    let file_menu = items
        .get(1)
        .and_then(MenuItemKind::as_submenu)
        .ok_or_else(|| std::io::Error::other("The default File menu is missing"))?;
    let window_menu = menu
        .get(WINDOW_SUBMENU_ID)
        .and_then(|item| item.as_submenu().cloned())
        .ok_or_else(|| std::io::Error::other("The default Window menu is missing"))?;

    // In the default macOS menu, each of these actions is last in its submenu.
    // The native Quit selector bypasses Tauri's exit callback, and both native
    // Close items capture Cmd+W, which DBTinker uses to close the active tab.
    for (submenu, id, label, shortcut) in [
        (app_menu, QUIT_MENU_ITEM, None, Some("Cmd+Q")),
        (
            file_menu,
            CLOSE_TAB_MENU_ITEM,
            Some("Close Tab"),
            Some("Cmd+W"),
        ),
        (
            &window_menu,
            CLOSE_WINDOW_MENU_ITEM,
            Some("Close Window"),
            None,
        ),
    ] {
        let items = submenu.items()?;
        let native = items
            .last()
            .and_then(MenuItemKind::as_predefined_menuitem)
            .ok_or_else(|| std::io::Error::other("A default menu action is missing"))?;
        let label = match label {
            Some(label) => label.to_owned(),
            None => native.text()?,
        };
        let item = MenuItem::with_id(app, id, label, true, shortcut)?;
        submenu.remove(native)?;
        submenu.append(&item)?;
    }
    Ok(menu)
}

#[cfg(target_os = "macos")]
pub(crate) fn handle_macos_menu(app: &AppHandle, event: tauri::menu::MenuEvent) {
    match event.id().as_ref() {
        QUIT_MENU_ITEM | CLOSE_WINDOW_MENU_ITEM => emit_close_request(app),
        CLOSE_TAB_MENU_ITEM => {
            let _ = app.emit("close-tab-requested", ());
        }
        _ => {}
    }
}

pub(crate) fn emit_close_request(app: &AppHandle) {
    let state = app.state::<AppState>();
    let request = {
        let Ok(lifecycle) = state.lifecycle() else {
            return;
        };
        if lifecycle.exiting {
            return;
        }
        AppCloseRequest::from_state(&state, &lifecycle)
    };
    if let Err(error) = app.emit("app-close-requested", request) {
        eprintln!("[dbtinker] could not forward close request: {error}");
    }
}

#[tauri::command]
pub(crate) fn get_sql_activity(state: State<'_, AppState>) -> Result<AppCloseRequest, AppError> {
    let lifecycle = state.lifecycle()?;
    Ok(AppCloseRequest::from_state(&state, &lifecycle))
}

#[tauri::command]
pub(crate) async fn load_workspace(
    state: State<'_, AppState>,
) -> Result<WorkspaceSnapshot, AppError> {
    let _lifecycle = state.lifecycle()?;
    state.storage.load_workspace()
}

#[tauri::command]
pub(crate) async fn save_workspace(
    state: State<'_, AppState>,
    snapshot: WorkspaceSnapshot,
) -> Result<(), AppError> {
    let lifecycle = state.lifecycle()?;
    if lifecycle.exiting {
        // A late debounced write may still be awaiting dispatch after the final save.
        return Ok(());
    }
    state.storage.save_workspace(&snapshot)
}

pub(super) fn prepare_exit(
    state: &AppState,
    confirmed_session_ids: &[String],
    snapshot: Option<&WorkspaceSnapshot>,
) -> Result<bool, AppError> {
    let mut lifecycle = state.lifecycle()?;
    if lifecycle.exiting {
        return Ok(false);
    }
    if !AppCloseRequest::from_state(state, &lifecycle).covered_by(confirmed_session_ids) {
        return Err(AppError::Validation(
            "SQL activity needs confirmation. Close the app again to review it.".into(),
        ));
    }
    if let Some(snapshot) = snapshot {
        state.storage.save_workspace(snapshot)?;
    }
    lifecycle.exiting = true;
    Ok(true)
}

#[tauri::command]
pub(crate) async fn confirm_app_close(
    app: AppHandle,
    state: State<'_, AppState>,
    confirmed_session_ids: Option<Vec<String>>,
    snapshot: Option<WorkspaceSnapshot>,
) -> Result<(), AppError> {
    if !prepare_exit(
        &state,
        confirmed_session_ids.as_deref().unwrap_or_default(),
        snapshot.as_ref(),
    )? {
        return Ok(());
    }
    if let Err(error) = state.registry.disconnect_all().await {
        eprintln!("[dbtinker] connection shutdown reported an error: {error}");
    }
    state
        .allow_exit
        .store(true, std::sync::atomic::Ordering::Release);
    app.exit(0);
    Ok(())
}

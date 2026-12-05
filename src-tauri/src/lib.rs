pub mod drivers;
pub mod error;
pub mod export;
pub mod keychain;
pub mod sql;
pub mod ssh;
pub mod storage;
pub mod types;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .run(tauri::generate_context!())
        .expect("error while running dbtinker");
}

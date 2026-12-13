mod commands;
pub mod drivers;
pub mod error;
pub mod export;
pub mod keychain;
pub mod sql;
pub mod ssh;
pub mod storage;
pub mod types;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use tauri::{Manager, RunEvent, WindowEvent};

use crate::drivers::ConnectionRegistry;
use crate::error::AppError;
use crate::keychain::{KeyringSecretStore, SecretStore};
use crate::storage::AppStorage;

#[derive(Default)]
struct Lifecycle {
    exiting: bool,
    running_sql: HashMap<String, usize>,
    active_exports: HashSet<String>,
}

impl Lifecycle {
    fn ensure_open(&self) -> Result<(), AppError> {
        if self.exiting {
            Err(AppError::Validation("The app is closing".into()))
        } else {
            Ok(())
        }
    }
}

struct AppState {
    storage: AppStorage,
    secrets: Box<dyn SecretStore>,
    registry: ConnectionRegistry,
    storage_mutex: Mutex<()>,
    lifecycle_mutex: Mutex<Lifecycle>,
    pubsub_tasks: Mutex<HashMap<String, tokio::task::AbortHandle>>,
    allow_exit: AtomicBool,
}

impl AppState {
    fn new(storage: AppStorage, secrets: Box<dyn SecretStore>) -> Self {
        Self {
            storage,
            secrets,
            registry: ConnectionRegistry::new(),
            storage_mutex: Mutex::default(),
            lifecycle_mutex: Mutex::default(),
            pubsub_tasks: Mutex::default(),
            allow_exit: AtomicBool::default(),
        }
    }

    fn storage_lock(&self) -> Result<MutexGuard<'_, ()>, AppError> {
        self.storage_mutex
            .lock()
            .map_err(|_| AppError::Storage("Storage lock poisoned".into()))
    }

    fn lifecycle(&self) -> Result<MutexGuard<'_, Lifecycle>, AppError> {
        self.lifecycle_mutex
            .lock()
            .map_err(|_| AppError::Connection("App lifecycle lock poisoned".into()))
    }

    fn begin_sql_work<'a>(&'a self, session_id: &'a str) -> Result<SqlWork<'a>, AppError> {
        let mut lifecycle = self.lifecycle()?;
        lifecycle.ensure_open()?;
        *lifecycle.running_sql.entry(session_id.into()).or_default() += 1;
        Ok(SqlWork {
            state: self,
            session_id,
        })
    }

    fn begin_export<'a>(
        &'a self,
        export_id: &'a str,
    ) -> Result<(Arc<AtomicBool>, ExportWork<'a>), AppError> {
        let mut lifecycle = self.lifecycle()?;
        lifecycle.ensure_open()?;
        if !lifecycle.active_exports.insert(export_id.into()) {
            return Err(AppError::Validation("Export ID is already active".into()));
        }
        let cancel = self.registry.register_export(export_id.into());
        Ok((
            cancel,
            ExportWork {
                state: self,
                export_id,
            },
        ))
    }
}

struct SqlWork<'a> {
    state: &'a AppState,
    session_id: &'a str,
}

impl Drop for SqlWork<'_> {
    fn drop(&mut self) {
        if let Ok(mut lifecycle) = self.state.lifecycle() {
            if let Some(count) = lifecycle.running_sql.get_mut(self.session_id) {
                *count -= 1;
                if *count == 0 {
                    lifecycle.running_sql.remove(self.session_id);
                }
            }
        }
    }
}

struct ExportWork<'a> {
    state: &'a AppState,
    export_id: &'a str,
}

impl Drop for ExportWork<'_> {
    fn drop(&mut self) {
        if let Ok(mut lifecycle) = self.state.lifecycle() {
            self.state.registry.unregister_export(self.export_id);
            lifecycle.active_exports.remove(self.export_id);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    use commands::{ai, connections, ddl, export, mongodb, query, redis, schema, table, workspace};

    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(workspace::guarded_macos_menu)
        .on_menu_event(workspace::handle_macos_menu);

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let paths = app.path();
            app.manage(AppState::new(
                AppStorage::new(paths.app_config_dir()?, paths.app_data_dir()?),
                Box::new(KeyringSecretStore::new()),
            ));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            connections::list_profiles,
            connections::save_profile,
            connections::delete_profile,
            connections::keychain_status,
            connections::test_connection,
            connections::connect_profile,
            connections::disconnect_profile,
            connections::list_databases,
            connections::switch_database,
            schema::introspect_schema,
            schema::get_table_structure,
            schema::get_object_definition,
            table::fetch_table_page,
            table::fetch_table_cell_value,
            table::peek_foreign_key,
            table::preview_staged_changes,
            table::commit_staged_changes,
            table::read_import_file,
            ddl::preview_create_database,
            ddl::create_database,
            ddl::preview_drop_database,
            ddl::drop_database,
            ddl::preview_create_table,
            ddl::create_table,
            ddl::preview_table_action,
            ddl::rename_table,
            ddl::truncate_table,
            ddl::drop_table,
            ddl::preview_table_ddl,
            ddl::apply_table_ddl,
            query::execute_sql_cursor,
            query::execute_sql_script,
            query::cancel_sql_execution,
            query::fetch_buffered_cell,
            query::reset_sql_session,
            query::close_sql_session,
            query::list_saved_queries,
            query::save_query,
            query::delete_saved_query,
            query::list_query_history,
            query::toggle_pin_query_history,
            query::delete_query_history_entry,
            query::clear_query_history,
            export::export_table,
            export::export_sql_result,
            export::cancel_export,
            export::write_text_file,
            workspace::get_sql_activity,
            workspace::load_workspace,
            workspace::save_workspace,
            workspace::confirm_app_close,
            redis::redis_scan_keys,
            redis::redis_get_key,
            redis::redis_set_key,
            redis::redis_set_ttl,
            redis::redis_rename_key,
            redis::redis_delete_keys,
            redis::redis_delete_prefix,
            redis::redis_get_info,
            redis::redis_execute_command,
            redis::redis_publish,
            redis::redis_pubsub_start,
            redis::redis_pubsub_stop,
            mongodb::mongo_list_collections,
            mongodb::mongo_find_documents,
            mongodb::mongo_insert_document,
            mongodb::mongo_replace_document,
            mongodb::mongo_delete_documents,
            mongodb::mongo_list_indexes,
            mongodb::mongo_create_collection,
            mongodb::mongo_drop_collection,
            mongodb::mongo_run_command,
            ai::ai_get_config,
            ai::ai_save_config,
            ai::ai_generate_query,
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle();
                if !app.state::<AppState>().allow_exit.load(Ordering::Acquire) {
                    api.prevent_close();
                    workspace::emit_close_request(app);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building dbtinker");
    app.run(|app, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if !app.state::<AppState>().allow_exit.load(Ordering::Acquire) {
                api.prevent_exit();
                workspace::emit_close_request(app);
            }
        }
    });
}

mod ai_assistant;
mod commands;
mod desktop_launch;
mod models;
mod profile_import;
mod remote_edit;
mod session;
mod session_tools;
mod ssh_preferences;
mod startup;
mod storage;
mod transfer;
mod updater;
mod vault_tools;
mod workspace_files;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(desktop_launch::on_second_instance));

    builder
        .plugin(tauri_plugin_dialog::init())
        .manage(desktop_launch::DesktopLaunchQueue::default())
        .manage(profile_import::ProfileImportState::default())
        .manage(session_tools::SessionToolsState::default())
        .manage(startup::StartupState::default())
        .setup(|app| {
            use tauri::Manager;
            startup::initialize(app.handle());
            desktop_launch::register(app);
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                {
                    // Remove redundant Win32 titlebar (whose top-left system icon closes the app on double-click)
                    // and use Eqush's unified custom titlebar with Windows window controls instead.
                    let _ = window.set_decorations(false);
                }
                // Safety fallback: ensure the window becomes visible even if frontend paint signal is delayed.
                let fallback_win = window.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(1800)).await;
                    if !fallback_win.is_visible().unwrap_or(true) {
                        let _ = fallback_win.show();
                        let _ = fallback_win.set_focus();
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup::get_startup_status,
            startup::retry_startup,
            commands::list_folders,
            commands::create_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::move_host_to_folder,
            commands::list_hosts,
            commands::save_host,
            commands::delete_host,
            commands::duplicate_host,
            commands::trust_host_key,
            commands::remove_trusted_host_key,
            commands::import_ssh_config,
            commands::connect_local_shell,
            commands::connect_ssh,
            commands::respond_ssh_auth,
            commands::cancel_ssh_attempt,
            commands::write_session,
            commands::broadcast_write_sessions,
            commands::zmodem_send_files,
            commands::zmodem_receive_dir,
            commands::zmodem_cancel,
            commands::resize_session,
            commands::close_session,
            commands::connect_remote_files,
            commands::disconnect_remote_files,
            commands::list_remote_dir,
            commands::remote_mkdir,
            commands::remote_rename,
            commands::remote_delete,
            commands::remote_chmod,
            commands::start_transfer,
            commands::cancel_transfer,
            commands::get_local_home_dir,
            commands::is_local_dir,
            commands::list_local_drives,
            commands::list_local_dir,
            commands::local_mkdir,
            commands::local_rename,
            commands::local_delete,
            workspace_files::pick_workspace_file,
            workspace_files::save_workspace_file,
            desktop_launch::take_desktop_launches,
            profile_import::preview_profile_import,
            profile_import::confirm_profile_import,
            remote_edit::read_remote_text,
            remote_edit::save_remote_text,
            session_tools::start_local_forward,
            session_tools::get_local_forward,
            session_tools::list_local_forwards,
            session_tools::stop_local_forward,
            session_tools::start_socks5_proxy,
            session_tools::list_socks5_proxies,
            session_tools::stop_socks5_proxy,
            session_tools::sample_server_metrics,
            vault_tools::generate_ssh_keypair,
            vault_tools::export_encrypted_backup,
            vault_tools::import_encrypted_backup,
            updater::get_app_version,
            updater::check_for_update,
            updater::download_and_launch_update,
            ai_assistant::ai_chat_completion,
            session::tmux::list_tmux_sessions,
            session::tmux::attach_tmux_session,
            ssh_preferences::get_ssh_preferences,
            ssh_preferences::save_ssh_preferences,
        ])
        .build(tauri::generate_context!())
        .expect("error while building HopSlate")
        .run(desktop_launch::on_run_event);
}

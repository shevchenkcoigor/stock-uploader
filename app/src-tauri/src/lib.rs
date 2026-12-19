mod caption_cmd;
mod checks;
pub mod core;
mod db;
mod describe_cmd;
mod error;
mod events;
mod fb_spike;
mod files;
mod notification_cmd;
mod portal_cmd;
mod prefs;
mod scan_cmd;
mod secrets;
mod settings;
mod summary;
mod updater_cmd;
mod upload_cmd;

// The WebDriver server lets any local process drive the app, so a release build must never contain it.
#[cfg(all(feature = "e2e", not(debug_assertions)))]
compile_error!("the `e2e` feature is only for debug test builds");

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // A failure is not fatal: the app then keeps using the old folder and tries again next time.
    if let Err(error) = core::migrate::migrate_data_dir(&prefs::old_data_dir(), &prefs::new_data_dir()) {
        eprintln!("could not copy the data of the previous app name: {error}");
    }
    let builder = tauri::Builder::default();
    #[cfg(feature = "e2e")]
    let builder = builder.plugin(tauri_plugin_wdio_webdriver::init());
    // Window tests on a developer's Mac must not take the focus or show a Dock icon.
    #[cfg(all(feature = "e2e", target_os = "macos"))]
    let builder = builder.setup(|app| {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        Ok(())
    });
    #[cfg(debug_assertions)]
    let builder = builder.manage(fb_spike::FbGate::default());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .manage(scan_cmd::ScanControl::default())
        .manage(caption_cmd::CaptionControl::default())
        .manage(upload_cmd::UploadControl::default())
        .manage(portal_cmd::PortalControl::default())
        .manage(portal_cmd::PortalEmbedGate::default())
        .invoke_handler(tauri::generate_handler![
            summary::status_summary,
            events::search_events,
            events::event_commands,
            settings::get_settings,
            settings::save_settings,
            checks::check_claude,
            checks::install_claude,
            checks::login_claude,
            checks::check_sftp,
            checks::trust_sftp_host_key,
            prefs::get_pref,
            prefs::set_pref,
            scan_cmd::scan_start,
            scan_cmd::scan_cancel,
            scan_cmd::problem_files,
            upload_cmd::upload_queue,
            upload_cmd::upload_prepare,
            upload_cmd::upload_start,
            upload_cmd::upload_pause,
            upload_cmd::upload_mark_submitted,
            upload_cmd::upload_mark_files_submitted,
            portal_cmd::portal_open,
            portal_cmd::portal_embed_open,
            portal_cmd::portal_embed_set_bounds,
            portal_cmd::portal_embed_hide,
            portal_cmd::portal_embed_close,
            portal_cmd::portal_fill,
            portal_cmd::portal_fill_uploaded,
            portal_cmd::portal_fill_cancel,
            notification_cmd::notification_test,
            caption_cmd::caption_models,
            caption_cmd::caption_start,
            caption_cmd::caption_cancel,
            describe_cmd::describe_files,
            describe_cmd::save_metadata,
            describe_cmd::bulk_apply,
            describe_cmd::set_files_status,
            describe_cmd::approve_files,
            describe_cmd::image_sizes,
            updater_cmd::backup_before_update,
            files::thumbnail,
            files::open_path,
            files::reveal_path,
            fb_spike::fb_spike_open,
            fb_spike::fb_spike_set_bounds,
            fb_spike::fb_spike_hide,
            fb_spike::fb_spike_close,
            fb_spike::fb_spike_publish,
            fb_spike::fb_spike_reload,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Stock Uploader")
        .run(|_app, _event| {
            // Dev-only Facebook harness (no-op without STOCK_FB_SPIKE_DIR).
            #[cfg(debug_assertions)]
            if matches!(_event, tauri::RunEvent::Ready) {
                fb_spike::start(_app);
            }
        });
}

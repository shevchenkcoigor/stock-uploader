//! The test system notification, to check that notifications reach the user.

use std::time::Duration;

use tauri::AppHandle;
use tauri_plugin_notification::{NotificationExt, PermissionState};

use crate::error::{AppError, AppResult};

const TEST_TITLE: &str = "Stock Uploader";
const TEST_BODY: &str = "Тестовое уведомление";

fn show_test(app: &AppHandle) -> AppResult<()> {
    let notification = app.notification();
    match notification.permission_state() {
        Ok(PermissionState::Granted) => {}
        Ok(_) => return Err(AppError::Check("уведомления не разрешены: разрешите их в настройках системы".into())),
        Err(error) => return Err(AppError::Check(format!("не удалось узнать разрешение на уведомления: {error}"))),
    }
    notification
        .builder()
        .title(TEST_TITLE)
        .body(TEST_BODY)
        .show()
        .map_err(|error| AppError::Check(format!("не удалось показать уведомление: {error}")))
}

/// Shows a test notification. With `delay_secs` it returns at once and shows it later from a background thread
/// (macOS hides banners of the focused app, so the user can switch away); errors then go to stderr.
#[tauri::command]
pub fn notification_test(app: AppHandle, delay_secs: Option<u32>) -> AppResult<()> {
    let Some(delay) = delay_secs else {
        return show_test(&app);
    };
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(u64::from(delay)));
        if let Err(error) = show_test(&app) {
            eprintln!("test notification: {error}");
        }
    });
    Ok(())
}

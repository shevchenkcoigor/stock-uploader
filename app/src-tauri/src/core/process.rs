//! Starting console programs (`claude`, the installer) from this windowed app.

use std::ffi::OsStr;
use std::process::Command;

/// A command that opens no console window on Windows. Windowed programs it starts, such as the browser for the
/// sign-in, are shown as usual.
pub fn quiet_command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    hide_console(&mut command);
    command
}

#[cfg(windows)]
fn hide_console(command: &mut Command) {
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    std::os::windows::process::CommandExt::creation_flags(command, CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_console(_command: &mut Command) {}

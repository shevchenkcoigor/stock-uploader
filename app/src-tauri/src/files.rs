//! Looking at image files: scaled thumbnails (cached on disk) and opening a file in the system.

use std::io::{BufReader, Cursor};
use std::path::{Path, PathBuf};
use std::process::Command;

use base64::Engine;
use image::{DynamicImage, ExtendedColorType, RgbImage, codecs::jpeg::JpegEncoder};
use sha2::{Digest, Sha256};

use crate::error::{AppError, AppResult};

const DEVICE_SCALE: u32 = 2; // drawn at twice the size so it stays sharp on retina screens
const THUMB_QUALITY: u8 = 82;
const CACHE_DIR: &str = "com.stock-uploader.desktop/thumbs";

fn cache_file(path: &Path, side: u32) -> Option<PathBuf> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    let key = format!("{}|{modified}|{}|{side}", path.display(), meta.len());
    let digest: String = Sha256::digest(key.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect();
    Some(dirs::cache_dir()?.join(CACHE_DIR).join(format!("{digest}.jpg")))
}

/// A scaled decode: JPEGs are shrunk while decoding, so even a 100 MP file stays fast.
fn decode_scaled(path: &Path, side: u32) -> Option<RgbImage> {
    let requested = u16::try_from(side).ok()?;
    let mut decoder = jpeg_decoder::Decoder::new(BufReader::new(std::fs::File::open(path).ok()?));
    decoder.read_info().ok()?;
    decoder.scale(requested, requested).ok()?;
    let pixels = decoder.decode().ok()?;
    let info = decoder.info()?;
    let (width, height) = (u32::from(info.width), u32::from(info.height));
    match info.pixel_format {
        jpeg_decoder::PixelFormat::RGB24 => RgbImage::from_raw(width, height, pixels),
        jpeg_decoder::PixelFormat::L8 => Some(
            image::GrayImage::from_raw(width, height, pixels).map(|gray| DynamicImage::ImageLuma8(gray).to_rgb8())?,
        ),
        _ => None,
    }
}

fn render(path: &Path, side: u32) -> Option<Vec<u8>> {
    let pixels = side * DEVICE_SCALE;
    let decoded = decode_scaled(path, pixels).or_else(|| image::open(path).ok().map(|image| image.to_rgb8()))?;
    let small = DynamicImage::ImageRgb8(decoded).thumbnail(pixels, pixels).to_rgb8();
    let mut bytes = Vec::new();
    JpegEncoder::new_with_quality(Cursor::new(&mut bytes), THUMB_QUALITY)
        .encode(small.as_raw(), small.width(), small.height(), ExtendedColorType::Rgb8)
        .ok()?;
    Some(bytes)
}

fn data_url(jpeg: &[u8]) -> String {
    format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(jpeg))
}

fn thumbnail_blocking(path: &str, side: u32) -> Option<String> {
    let path = Path::new(path);
    let cached = cache_file(path, side);
    if let Some(bytes) = cached.as_ref().and_then(|file| std::fs::read(file).ok()) {
        return Some(data_url(&bytes));
    }
    let bytes = render(path, side)?;
    if let Some(file) = cached {
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(file, &bytes); // a missing cache only costs time
    }
    Some(data_url(&bytes))
}

/// A data URL of the scaled picture, or `None` when it cannot be read (the page shows a placeholder).
#[tauri::command]
pub async fn thumbnail(path: String, side: u32) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || thumbnail_blocking(&path, side)).await.ok().flatten()
}

/// A program to start; `raw_last` passes the last argument to Windows unescaped (it carries its own quotes).
#[derive(Debug, PartialEq, Eq)]
struct Launch {
    program: &'static str,
    args: Vec<String>,
    raw_last: bool,
}

impl Launch {
    fn new(program: &'static str, args: Vec<String>) -> Self {
        Self { program, args, raw_last: false }
    }

    fn run(self) -> AppResult<()> {
        let mut command = Command::new(self.program);
        let plain = if self.raw_last { self.args.len().saturating_sub(1) } else { self.args.len() };
        command.args(&self.args[..plain]);
        #[cfg(windows)]
        if self.raw_last {
            use std::os::windows::process::CommandExt;
            command.raw_arg(&self.args[plain]);
        }
        command
            .spawn()
            .map(|_| ())
            .map_err(|error| AppError::Check(format!("Не удалось выполнить {}: {error}", self.program)))
    }
}

/// An existing absolute path; relative or option-like (`-x`) values never reach a program.
fn require_file(path: &str) -> AppResult<()> {
    if !Path::new(path).is_absolute() {
        return Err(AppError::Invalid("Путь должен быть абсолютным".to_string()));
    }
    if Path::new(path).exists() {
        return Ok(());
    }
    Err(AppError::Invalid(format!("Файл не найден: {path}")))
}

#[derive(Clone, Copy)]
enum Os {
    Mac,
    Windows,
    Other,
}

const fn current_os() -> Os {
    if cfg!(target_os = "macos") {
        Os::Mac
    } else if cfg!(target_os = "windows") {
        Os::Windows
    } else {
        Os::Other
    }
}

/// How to open `path` with the system default application.
fn open_command(os: Os, path: &str) -> Launch {
    let program = match os {
        Os::Mac => "open",
        Os::Windows => "explorer",
        Os::Other => "xdg-open",
    };
    Launch::new(program, vec![path.to_string()])
}

/// How to show `path` in the file manager (Linux opens the parent folder).
fn reveal_command(os: Os, path: &str) -> Launch {
    match os {
        Os::Mac => Launch::new("open", vec!["-R".to_string(), path.to_string()]),
        Os::Windows => Launch { program: "explorer", args: vec![format!("/select,\"{path}\"")], raw_last: true },
        Os::Other => {
            let parent = Path::new(path).parent().map(|dir| dir.display().to_string()).unwrap_or_default();
            Launch::new("xdg-open", vec![parent])
        }
    }
}

/// Opens the file with the system default application; an error when it is missing or the path is not absolute.
#[tauri::command]
pub fn open_path(path: String) -> AppResult<()> {
    require_file(&path)?;
    open_command(current_os(), &path).run()
}

/// Shows the file in Finder / Explorer / the file manager without touching it; same errors as `open_path`.
#[tauri::command]
pub fn reveal_path(path: String) -> AppResult<()> {
    require_file(&path)?;
    reveal_command(current_os(), &path).run()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launch(program: &'static str, args: &[&str], raw_last: bool) -> Launch {
        Launch { program, args: args.iter().map(ToString::to_string).collect(), raw_last }
    }

    #[test]
    fn reveal_command_per_platform() {
        assert_eq!(reveal_command(Os::Mac, "/a/b c.jpg"), launch("open", &["-R", "/a/b c.jpg"], false));
        assert_eq!(
            reveal_command(Os::Windows, "C:\\a b\\c.jpg"),
            launch("explorer", &["/select,\"C:\\a b\\c.jpg\""], true)
        );
        assert_eq!(reveal_command(Os::Other, "/a/b.jpg"), launch("xdg-open", &["/a"], false));
    }

    #[test]
    fn open_command_per_platform() {
        assert_eq!(open_command(Os::Mac, "/a/b.jpg"), launch("open", &["/a/b.jpg"], false));
        assert_eq!(open_command(Os::Windows, "x"), launch("explorer", &["x"], false));
        assert_eq!(open_command(Os::Other, "x"), launch("xdg-open", &["x"], false));
    }

    #[test]
    fn relative_and_option_like_paths_are_rejected() {
        for path in ["-R", "-rf", "relative/a.jpg", "a.jpg", ""] {
            let error = require_file(path).unwrap_err();
            assert!(matches!(&error, AppError::Invalid(text) if text == "Путь должен быть абсолютным"), "{path}");
            assert!(matches!(open_path(path.to_string()), Err(AppError::Invalid(_))));
            assert!(matches!(reveal_path(path.to_string()), Err(AppError::Invalid(_))));
        }
    }

    #[test]
    fn missing_absolute_file_is_an_error_before_any_launch() {
        let missing = std::env::temp_dir().join("definitely-not-here-97.jpg");
        let error = require_file(&missing.display().to_string()).unwrap_err();
        assert!(matches!(&error, AppError::Invalid(text) if text.starts_with("Файл не найден")));
        // the commands run `require_file` first and return its error; a spawn failure would be `AppError::Check`
        let path = missing.display().to_string();
        assert!(matches!(open_path(path.clone()), Err(AppError::Invalid(_))));
        assert!(matches!(reveal_path(path), Err(AppError::Invalid(_))));
    }

    #[test]
    fn existing_absolute_file_passes() {
        let file = std::env::temp_dir().join("files-rs-exists-97.txt");
        std::fs::write(&file, b"x").unwrap();
        assert!(require_file(&file.display().to_string()).is_ok());
        let _ = std::fs::remove_file(file);
    }
}

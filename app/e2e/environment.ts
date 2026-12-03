// The app's settings and database live under a new temporary HOME, so a local run touches neither the
// developer's settings nor their database. The launcher creates it and the workers inherit the path. Nothing
// here removes files: the folder stays in the system temp directory, which the OS cleans.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encode } from 'jpeg-js'

export const home = (process.env.STOCK_E2E_HOME ??= mkdtempSync(join(tmpdir(), 'stock-e2e-')))
export const pictures = join(home, 'pictures')
export const database = join(home, 'db', 'state.db')
const executable = process.platform === 'win32' ? 'stock-uploader.exe' : 'stock-uploader'
// STOCK_E2E_BINARY: a copy of the test build, for when another build in the same checkout replaces the original
export const appBinary =
  process.env.STOCK_E2E_BINARY ?? join(import.meta.dirname, '../src-tauri/target/debug', executable)
export const pictureNames = ['first.jpg', 'second.jpg']
// Folders for the Scan page: `tree` holds top.jpg, small.jpg (too small for Adobe) and sub/deep.jpg; `empty` nothing.
export const tree = join(home, 'tree')
export const emptyFolder = join(home, 'empty')
export const missingFolder = join(home, 'missing')

const windows = process.platform === 'win32'
const dataDirs: Partial<Record<NodeJS.Platform, string>> = {
  darwin: join(home, 'Library', 'Application Support'),
  win32: join(home, 'data'),
}
const dataDir = dataDirs[process.platform] ?? join(home, '.local', 'share')
export const settingsFile = join(dataDir, 'com.stock-uploader.desktop', 'settings.json')
export const hostKeysFile = join(dataDir, 'Stock Uploader', 'sftp_hosts.json')

// Stands in for `claude`: no scenario may reach the real one.
const fakeClaude = join(home, windows ? 'fake-claude.exe' : 'fake-claude')
// The pristine stand-in, copied to `fakeClaude` at the start and by the stand-in installer.
const claudeTemplate = join(home, windows ? 'claude-template.exe' : 'claude-template')
const fakeInstaller = join(home, windows ? 'fake-installer.exe' : 'fake-installer')
/** The stand-in `claude` the app looks at; a test may remove it (`restoreClaude` puts it back). */
export const claudeProgram = fakeClaude
/**
 * Switches that steer the stand-ins, as files next to the program they steer (a missing file is "off"):
 * `loggedOut` makes `auth status` report no login until `auth login` removes it; `loginFails` makes `auth login`
 * exit 1; `loginHold` and `installHold` keep that program running while the file exists; `installFails` makes the
 * installer exit 1.
 */
export const claudeFlags = {
  loggedOut: `${fakeClaude}.logged-out`,
  loginFails: `${fakeClaude}.login-fails`,
  loginHold: `${fakeClaude}.login-hold`,
  installFails: `${fakeInstaller}.fails`,
  installHold: `${fakeInstaller}.hold`,
}
const claudeAnswer = join(home, 'claude-answer.json')

// The app sends its own previews, named img001.jpg and on, in the order the files were scanned.
export const described = {
  title: 'A red fox sits in fresh snow',
  keywords: ['fox', 'snow', 'winter'],
  category: '1',
}
export const flagged = {
  title: 'A bronze statue in a city park',
  keywords: ['statue', 'park'],
  category: '2',
  reason: 'resembles a real person',
}

// The fake portal page the «Открыть портал» button opens in the test build. The launcher serves it on a free port
// and sets STOCK_E2E_PORTAL_PORT and STOCK_E2E_PORTAL_URL before the app starts; the workers inherit the port.
export const portalPort = () => Number(process.env.STOCK_E2E_PORTAL_PORT)

// Given to the test build in place of the keychain, and expected by the local SFTP server.
export const sftpLogin = { user: 'e2e-user', password: 'e2e-password' }

export const appEnv = {
  HOME: home,
  XDG_DATA_HOME: join(home, '.local', 'share'),
  XDG_CONFIG_HOME: join(home, '.config'),
  XDG_CACHE_HOME: join(home, '.cache'),
  STOCK_STATE_DB: database,
  STOCK_CLAUDE_PATH: fakeClaude,
  STOCK_E2E_CLAUDE_INSTALLER: fakeInstaller,
  // read only by Windows builds' stand-in for HOME; see `data_root` in prefs.rs
  ...(windows ? { STOCK_E2E_DATA_DIR: dataDir } : {}),
  STOCK_E2E_SFTP_PASSWORD: sftpLogin.password,
}

// Adobe Stock takes pictures of 4 megapixels and more, so smaller ones would be listed as problems.
const WIDTH = 2400
const HEIGHT = 1800
const BYTES_PER_PIXEL = 4

/** Two different JPEGs: identical files would count as duplicates of each other. */
export function writePictures(): void {
  mkdirSync(pictures, { recursive: true })
  pictureNames.forEach((name, index) => {
    const data = Buffer.alloc(WIDTH * HEIGHT * BYTES_PER_PIXEL)
    for (let pixel = 0; pixel < WIDTH * HEIGHT; pixel += 1) {
      const at = pixel * BYTES_PER_PIXEL
      data[at] = (pixel % WIDTH) % 256
      data[at + 1] = Math.floor(pixel / WIDTH) % 256
      data[at + 2] = index * 200
      data[at + 3] = 255
    }
    writeFileSync(join(pictures, name), encode({ data, width: WIDTH, height: HEIGHT }, 90).data)
  })
}

const authStatus =
  '{"loggedIn": true, "email": "e2e@example.com", "subscriptionType": "pro", "loginExpiresAt": "2027-01-01T00:00:00.000Z"}'
const loggedOutStatus = '{"loggedIn": false}'

/**
 * A program that answers `auth login` with nothing, `auth status` with a logged-in status and every other call
 * with the same description of two pictures; the second one needs a person. The `claudeFlags` steer the login.
 * Also writes the installer stand-in, which puts a copy of this program back at the path the app looks at.
 */
export function writeFakeClaude(): void {
  const item = (file: string, source: typeof described, reason: string) => ({
    file,
    title: source.title,
    keywords: source.keywords,
    category: Number(source.category),
    people_visible: false,
    content_type: 'photo',
    review_reason: reason,
  })
  const items = [item('img001.jpg', described, ''), item('img002.jpg', flagged, flagged.reason)]
  writeFileSync(claudeAnswer, JSON.stringify({ structured_output: { items } }))
  if (windows) compileStandIns()
  else {
    const claude = `#!/bin/sh
me="$0"
if [ "$1" = auth ] && [ "$2" = login ]; then
  while [ -e "$me.login-hold" ]; do sleep 0.05; done
  if [ -e "$me.login-fails" ]; then echo 'login failed' >&2; exit 1; fi
  rm -f "$me.logged-out"
  exit 0
fi
if [ "$1" = auth ] && [ "$2" = status ]; then
  if [ -e "$me.logged-out" ]; then printf '%s' '${loggedOutStatus}'; exit 1; fi
  printf '%s' '${authStatus}'
  exit 0
fi
cat '${claudeAnswer}'
`
    const installer = `#!/bin/sh
echo 'e2e installer ran'
while [ -e "$0.hold" ]; do sleep 0.05; done
if [ -e "$0.fails" ]; then echo 'download failed' >&2; exit 1; fi
cp '${claudeTemplate}' '${fakeClaude}'
`
    writeFileSync(claudeTemplate, claude, { mode: 0o755 })
    writeFileSync(fakeInstaller, installer, { mode: 0o755 })
  }
  restoreClaude()
}

/** Puts the stand-in `claude` back (an installer test removes it) and switches every flag off. */
export function restoreClaude(): void {
  for (const flag of Object.values(claudeFlags)) rmSync(flag, { force: true })
  if (!existsSync(fakeClaude)) copyFileSync(claudeTemplate, fakeClaude)
}

// A batch file would not do: Rust refuses to pass it the multi-line prompt, so Windows gets real programs.
function compileStandIns(): void {
  const claude = `use std::path::Path;
fn main() {
    let me = std::env::current_exe().unwrap().to_string_lossy().into_owned();
    let flag = |name: &str| Path::new(&format!("{me}.{name}")).exists();
    let args: Vec<String> = std::env::args().skip(1).take(2).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["auth", "login"] => {
            while flag("login-hold") {
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            if flag("login-fails") {
                eprintln!("login failed");
                std::process::exit(1);
            }
            let _ = std::fs::remove_file(format!("{me}.logged-out"));
        }
        ["auth", "status"] => {
            if flag("logged-out") {
                print!("{}", r#"${loggedOutStatus}"#);
                std::process::exit(1);
            }
            print!("{}", r#"${authStatus}"#);
        }
        _ => print!("{}", include_str!(r"${claudeAnswer}")),
    }
}
`
  const installer = `use std::path::Path;
fn main() {
    let me = std::env::current_exe().unwrap().to_string_lossy().into_owned();
    println!("e2e installer ran");
    while Path::new(&format!("{me}.hold")).exists() {
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    if Path::new(&format!("{me}.fails")).exists() {
        eprintln!("download failed");
        std::process::exit(1);
    }
    std::fs::copy(r"${claudeTemplate}", r"${fakeClaude}").unwrap();
}
`
  const sources: Array<[string, string, string]> = [
    ['fake-claude.rs', claude, claudeTemplate],
    ['fake-installer.rs', installer, fakeInstaller],
  ]
  for (const [name, program, output] of sources) {
    const source = join(home, name)
    writeFileSync(source, program)
    // run from the repository, so that rust-toolchain.toml picks the compiler
    execFileSync('rustc', [source, '-o', output], { cwd: import.meta.dirname, stdio: 'inherit' })
  }
}

/** Copies of the pictures in a folder with a subfolder, one file Adobe would refuse, and an empty folder. */
export function writeScanFolders(): void {
  mkdirSync(join(tree, 'sub'), { recursive: true })
  mkdirSync(emptyFolder, { recursive: true })
  copyFileSync(join(pictures, pictureNames[0]), join(tree, 'top.jpg'))
  copyFileSync(join(pictures, pictureNames[1]), join(tree, 'sub', 'deep.jpg'))
  const side = 100
  const data = Buffer.alloc(side * side * BYTES_PER_PIXEL, 200)
  writeFileSync(join(tree, 'small.jpg'), encode({ data, width: side, height: side }, 90).data)
}

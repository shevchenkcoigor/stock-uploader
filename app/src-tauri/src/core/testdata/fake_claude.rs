//! Stand-in for the `claude` CLI, compiled by the caption tests; not part of the app.
//! A real program, because Windows runs no shell scripts and Rust refuses to pass the multi-line prompt to a
//! batch file. Records its arguments in `<itself>.args` and stdin (the prompt) in `<itself>.stdin`, prints `<itself>.output`, exits with `<itself>.exit`.

fn main() {
    let mut args = std::env::args();
    let me = args.next().expect("own path");
    let args: Vec<String> = args.collect();
    if args.first().map(String::as_str) == Some("auth") {
        // `auth login` / `auth status` never touch the caption files: an own record, `<itself>.login-exit` to fail
        use std::io::Write;
        let mut calls = std::fs::OpenOptions::new().create(true).append(true).open(format!("{me}.auth-args")).expect("record");
        writeln!(calls, "{}", args.join(" ")).expect("record the auth call");
        if args.get(1).map(String::as_str) == Some("login") {
            let code = std::fs::read_to_string(format!("{me}.login-exit")).map_or(0, |text| text.trim().parse().unwrap_or(1));
            if code == 0 {
                std::fs::write(format!("{me}.logged-in"), "").expect("record the login");
            } else {
                eprintln!("login failed");
            }
            std::process::exit(code);
        }
        // `auth status`: `<itself>.status-before` is printed (exit 1) until a login succeeded, if present; else
        // `<itself>.status`, else a logged-in account
        let logged_in = std::path::Path::new(&format!("{me}.logged-in")).exists();
        let before = std::fs::read_to_string(format!("{me}.status-before")).ok().filter(|_| !logged_in);
        let shown = before.clone().or_else(|| std::fs::read_to_string(format!("{me}.status")).ok());
        println!("{}", shown.unwrap_or_else(|| "{\"loggedIn\": true, \"email\": \"me@example.com\", \"orgId\": \"secret\"}".into()));
        std::process::exit(i32::from(before.is_some()));
    }
    let recorded: String = args.iter().map(|arg| arg.clone() + "\n").collect();
    std::fs::write(format!("{me}.args"), recorded).expect("record the arguments");
    let mut prompt = String::new();
    let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut prompt);
    std::fs::write(format!("{me}.stdin"), prompt).expect("record the prompt");
    print!("{}", std::fs::read_to_string(format!("{me}.output")).expect("read the answer"));
    let code = std::fs::read_to_string(format!("{me}.exit")).expect("read the exit code");
    std::process::exit(code.parse().expect("exit code"));
}

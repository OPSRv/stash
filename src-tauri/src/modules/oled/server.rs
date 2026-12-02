//! Tiny read-only HTTP server the OLED device polls.
//!
//! macOS Local Network privacy blocks Stash's *outgoing* LAN connections,
//! but inbound ones are allowed — so instead of pushing frames, Stash
//! listens on `0.0.0.0:<port>` and the ESP32 pulls:
//!
//! - `GET /oled/screen` → `200 text/plain; charset=utf-8`, exactly three
//!   lines: `<title>\n<text>\n<progress>\n` (`0.000`..`1.000`, or empty
//!   when there is no bar).
//! - `GET /oled/ping` → `ok`.
//! - Anything else → 404.
//!
//! Both routes count as a device poll (remote IP + optional `X-Device-Fw`
//! header are handed to [`Handler::on_poll`]). The accept loop wakes every
//! `ACCEPT_POLL` so [`Handler::tick`] can detect a device going silent.
//! Requests are tiny and arrive ~1/s, so they are served inline on the
//! accept thread. Generic over [`Handler`] so tests run it without Tauri.

use std::net::{IpAddr, SocketAddr, TcpListener};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use tiny_http::{Header, Method, Response, Server, StatusCode};

use super::screen::Screen;

const ACCEPT_POLL: Duration = Duration::from_millis(250);

pub const SCREEN_PATH: &str = "/oled/screen";
pub const PING_PATH: &str = "/oled/ping";

/// One request from the device.
#[derive(Debug, Clone, PartialEq)]
pub struct Poll {
    pub remote: Option<IpAddr>,
    /// `X-Device-Fw` request header, if sent.
    pub fw: Option<String>,
}

pub trait Handler: Send + Sync + 'static {
    /// Called for every request to a known route, before responding.
    fn on_poll(&self, poll: Poll);
    /// The frame to serve on `GET /oled/screen`.
    fn screen(&self) -> Screen;
    /// Called every `ACCEPT_POLL` (and after each request).
    fn tick(&self) {}
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Route {
    Screen,
    Ping,
    NotFound,
}

pub fn route(method: &Method, url: &str) -> Route {
    if method != &Method::Get {
        return Route::NotFound;
    }
    let path = url.split_once('?').map_or(url, |(p, _)| p);
    match path {
        SCREEN_PATH => Route::Screen,
        PING_PATH => Route::Ping,
        _ => Route::NotFound,
    }
}

/// `<title>\n<text>\n<progress>\n` — line breaks inside fields are dropped
/// so the device can always split on `\n`.
pub fn screen_body(s: &Screen) -> String {
    let one_line = |v: &str| v.chars().filter(|c| *c != '\r' && *c != '\n').collect::<String>();
    let progress = s
        .progress
        .map(|p| format!("{:.3}", p.clamp(0.0, 1.0)))
        .unwrap_or_default();
    format!("{}\n{}\n{}\n", one_line(&s.title), one_line(&s.text), progress)
}

/// A running server. Dropping it stops the accept loop and frees the port.
pub struct HttpServer {
    addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

impl HttpServer {
    /// Bind `addr` (port 0 = ephemeral) and start serving.
    pub fn start<H: Handler>(addr: SocketAddr, handler: Arc<H>) -> Result<Self, String> {
        let listener = bind(addr)?;
        let addr = listener.local_addr().map_err(|e| e.to_string())?;
        let server = Server::from_listener(listener, None).map_err(|e| e.to_string())?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&shutdown);
        let join = std::thread::Builder::new()
            .name("oled-server".into())
            .spawn(move || accept_loop(server, handler, flag))
            .map_err(|e| e.to_string())?;
        Ok(Self {
            addr,
            shutdown,
            join: Some(join),
        })
    }

    pub fn port(&self) -> u16 {
        self.addr.port()
    }
}

/// tiny_http releases a dropped listener asynchronously (its accept
/// thread is not joined), so an immediate restart on the same port may
/// briefly see `AddrInUse` — retry for up to ~1 s before reporting it.
fn bind(addr: SocketAddr) -> Result<TcpListener, String> {
    let mut attempts = 0;
    loop {
        match TcpListener::bind(addr) {
            Ok(l) => return Ok(l),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && attempts < 20 => {
                attempts += 1;
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

impl Drop for HttpServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

fn accept_loop<H: Handler>(server: Server, handler: Arc<H>, shutdown: Arc<AtomicBool>) {
    while !shutdown.load(Ordering::SeqCst) {
        match server.recv_timeout(ACCEPT_POLL) {
            Ok(Some(req)) => serve(req, handler.as_ref()),
            Ok(None) => {}
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
        handler.tick();
    }
}

fn serve<H: Handler>(req: tiny_http::Request, handler: &H) {
    let route = route(req.method(), req.url());
    if route == Route::NotFound {
        let _ = req.respond(Response::from_string("not found").with_status_code(StatusCode(404)));
        return;
    }
    handler.on_poll(Poll {
        remote: req.remote_addr().map(|a| a.ip()),
        fw: req
            .headers()
            .iter()
            .find(|h| h.field.equiv("X-Device-Fw"))
            .map(|h| h.value.as_str().trim().to_string())
            .filter(|v| !v.is_empty()),
    });
    let body = match route {
        Route::Screen => screen_body(&handler.screen()),
        _ => "ok".to_string(),
    };
    let content_type =
        Header::from_bytes(&b"Content-Type"[..], &b"text/plain; charset=utf-8"[..]).expect("static header");
    let _ = req.respond(Response::from_string(body).with_header(content_type));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, TcpStream};
    use std::sync::Mutex;

    #[test]
    fn screen_body_is_three_lines() {
        let s = Screen {
            title: "POMO\r\nDORO".into(),
            text: "Focus\n12:30".into(),
            progress: Some(0.25),
        };
        assert_eq!(screen_body(&s), "POMODORO\nFocus12:30\n0.250\n");
        let s = Screen {
            progress: None,
            ..s
        };
        assert_eq!(screen_body(&s), "POMODORO\nFocus12:30\n\n");
        let s = Screen {
            progress: Some(1.7),
            ..s
        };
        assert!(screen_body(&s).ends_with("\n1.000\n"));
    }

    #[test]
    fn routes() {
        assert_eq!(route(&Method::Get, "/oled/screen"), Route::Screen);
        assert_eq!(route(&Method::Get, "/oled/screen?x=1"), Route::Screen);
        assert_eq!(route(&Method::Get, "/oled/ping"), Route::Ping);
        assert_eq!(route(&Method::Post, "/oled/screen"), Route::NotFound);
        assert_eq!(route(&Method::Get, "/"), Route::NotFound);
        assert_eq!(route(&Method::Get, "/oled/screen/x"), Route::NotFound);
    }

    #[derive(Default)]
    struct Fake {
        polls: Mutex<Vec<Poll>>,
    }

    impl Handler for Fake {
        fn on_poll(&self, poll: Poll) {
            self.polls.lock().unwrap().push(poll);
        }
        fn screen(&self) -> Screen {
            Screen {
                title: "Привіт".into(),
                text: "line\nbreak".into(),
                progress: Some(0.5),
            }
        }
    }

    fn get(port: u16, path: &str, extra: &str) -> (String, String) {
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        write!(
            s,
            "GET {path} HTTP/1.1\r\nHost: x\r\n{extra}Connection: close\r\n\r\n"
        )
        .unwrap();
        let mut raw = String::new();
        s.read_to_string(&mut raw).unwrap();
        let (head, body) = raw.split_once("\r\n\r\n").unwrap();
        (head.to_string(), body.to_string())
    }

    #[test]
    fn serves_screen_ping_and_404_over_tcp() {
        let fake = Arc::new(Fake::default());
        let srv = HttpServer::start(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            Arc::clone(&fake),
        )
        .unwrap();
        let port = srv.port();
        assert_ne!(port, 0);

        let (head, body) = get(port, "/oled/screen", "X-Device-Fw: 1.2.3\r\n");
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert!(
            head.to_lowercase().contains("content-type: text/plain; charset=utf-8"),
            "{head}"
        );
        assert_eq!(body, "Привіт\nlinebreak\n0.500\n");

        let (head, body) = get(port, "/oled/ping", "");
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(body, "ok");

        let (head, _) = get(port, "/api/display", "");
        assert!(head.starts_with("HTTP/1.1 404"), "{head}");

        let polls = fake.polls.lock().unwrap().clone();
        assert_eq!(polls.len(), 2, "404 is not a poll");
        assert_eq!(polls[0].fw.as_deref(), Some("1.2.3"));
        assert_eq!(polls[0].remote, Some(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert_eq!(polls[1].fw, None);

        // Stop + immediate restart on the same port (enable/disable flip).
        drop(srv);
        let srv = HttpServer::start(
            SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
            Arc::clone(&fake),
        )
        .unwrap();
        assert_eq!(get(srv.port(), "/oled/ping", "").1, "ok");
    }
}

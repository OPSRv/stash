//! IPv4-only, cached DNS resolver for the OLED client.
//!
//! macOS `getaddrinfo(AF_UNSPEC)` on an mDNS `.local` name waits ~5 s for
//! an AAAA answer the ESP32 never sends; `AF_INET` answers in a few ms.
//! reqwest's default resolver (and `tokio::net::lookup_host`) use
//! `AF_UNSPEC`, so we plug in our own: `AF_INET` hints, run on the
//! blocking pool, result cached until `clear()` (called after a failed
//! request). IP-literal hosts never reach a resolver.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::{Arc, Mutex};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

#[derive(Default)]
pub struct Ipv4Resolver {
    cache: Arc<Mutex<HashMap<String, Vec<Ipv4Addr>>>>,
}

impl Ipv4Resolver {
    /// Drop cached addresses so the next request re-resolves.
    pub fn clear(&self) {
        self.cache.lock().unwrap().clear();
    }
}

impl Resolve for Ipv4Resolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_string();
        let cache = Arc::clone(&self.cache);
        Box::pin(async move {
            let cached = cache.lock().unwrap().get(&host).cloned();
            let ips = match cached {
                Some(ips) => ips,
                None => {
                    let h = host.clone();
                    let ips = tokio::task::spawn_blocking(move || lookup_v4(&h))
                        .await
                        .map_err(|e| e.to_string())??;
                    cache.lock().unwrap().insert(host, ips.clone());
                    ips
                }
            };
            // Port is overwritten by the connector with the URL's port.
            let addrs: Addrs = Box::new(
                ips.into_iter()
                    .map(|ip| SocketAddr::V4(SocketAddrV4::new(ip, 0))),
            );
            Ok(addrs)
        })
    }
}

/// Blocking `getaddrinfo` with `AF_INET` hints.
fn lookup_v4(host: &str) -> Result<Vec<Ipv4Addr>, Box<dyn std::error::Error + Send + Sync>> {
    let c_host = std::ffi::CString::new(host)?;
    // SAFETY: zeroed `addrinfo` is the documented "no hints" baseline.
    let mut hints: libc::addrinfo = unsafe { std::mem::zeroed() };
    hints.ai_family = libc::AF_INET;
    hints.ai_socktype = libc::SOCK_STREAM;
    let mut res: *mut libc::addrinfo = std::ptr::null_mut();
    // SAFETY: valid C string + hints; `res` freed below with freeaddrinfo.
    let rc = unsafe { libc::getaddrinfo(c_host.as_ptr(), std::ptr::null(), &hints, &mut res) };
    if rc != 0 {
        return Err(format!("cannot resolve {host} (getaddrinfo {rc})").into());
    }
    let mut out = Vec::new();
    let mut cur = res;
    while !cur.is_null() {
        // SAFETY: walking the list getaddrinfo returned; AF_INET entries
        // carry a `sockaddr_in`.
        unsafe {
            let ai = &*cur;
            if ai.ai_family == libc::AF_INET && !ai.ai_addr.is_null() {
                let sin = &*(ai.ai_addr as *const libc::sockaddr_in);
                let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                if !out.contains(&ip) {
                    out.push(ip);
                }
            }
            cur = ai.ai_next;
        }
    }
    // SAFETY: `res` came from a successful getaddrinfo.
    unsafe { libc::freeaddrinfo(res) };
    if out.is_empty() {
        return Err(format!("no IPv4 address for {host}").into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::lookup_v4;

    #[test]
    fn resolves_localhost_v4() {
        assert!(lookup_v4("localhost")
            .unwrap()
            .contains(&std::net::Ipv4Addr::LOCALHOST));
    }

    /// Live check against the real device (needs it on the LAN):
    /// `cargo test --manifest-path src-tauri/Cargo.toml oled_live -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn oled_live_device_roundtrip() {
        use crate::modules::oled::driver::{fetch_info, post_display};
        use crate::modules::oled::screen::Screen;
        let state = crate::modules::oled::state::OledState::new(
            std::env::temp_dir().join("stash-oled-live-test.json"),
        );
        let host = "stash-oled.local";
        let t = std::time::Instant::now();
        let info = fetch_info(&state.client, host).await.expect("info");
        println!("info (cold resolve) {:?}: {info:?}", t.elapsed());
        for i in 0..3 {
            let t = std::time::Instant::now();
            let s = Screen {
                title: "OLED TEST".into(),
                text: format!("ping {i}"),
                progress: Some(i as f32 / 2.0),
            };
            post_display(&state.client, host, &s, None)
                .await
                .expect("display");
            println!("POST /api/display #{i}: {:?}", t.elapsed());
        }
        let t = std::time::Instant::now();
        let s = Screen {
            title: "STASH".into(),
            text: "module ready".into(),
            progress: None,
        };
        post_display(&state.client, host, &s, Some(10))
            .await
            .expect("final");
        println!("final STASH / module ready (hold 10): {:?}", t.elapsed());
    }
}

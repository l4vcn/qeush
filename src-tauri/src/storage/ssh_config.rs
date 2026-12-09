use crate::models::{AuthType, HostProtocol, SaveHostPayload, MAX_SSH_JUMPS};
use anyhow::{ensure, Context, Result};
use glob::{glob_with, MatchOptions, Pattern};
use std::collections::HashSet;
use std::io::{ErrorKind, Read};
use std::net::Ipv6Addr;
use std::path::{Component, Path, PathBuf};

const MAX_CONFIG_FILES: usize = 128;
const MAX_INCLUDE_DEPTH: usize = 16;
const MAX_CONFIG_BYTES: usize = 2 * 1024 * 1024;
const MAX_CONFIG_DIRECTIVES: usize = 16_384;
const MAX_IMPORTED_HOSTS: usize = 1024;

#[derive(Debug)]
pub(super) struct JumpTarget<'a> {
    pub host: &'a str,
    pub port: Option<u16>,
    pub username: Option<&'a str>,
}

pub(crate) fn default_ssh_user() -> String {
    std::env::var("USER")
        .or_else(|_| std::env::var("USERNAME"))
        .unwrap_or_else(|_| "root".to_string())
}

fn parse_port(raw: &str) -> Option<u16> {
    raw.parse().ok().filter(|&port| port > 0)
}

fn valid_ipv6(host: &str) -> bool {
    if let Some((address, zone)) = host.split_once('%') {
        address.parse::<Ipv6Addr>().is_ok()
            && !zone.is_empty()
            && zone
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
    } else {
        host.parse::<Ipv6Addr>().is_ok()
    }
}

fn parse_jump_target(raw: &str) -> Option<JumpTarget<'_>> {
    let endpoint = raw.strip_prefix("ssh://").unwrap_or(raw);
    let (username, address) = match endpoint.split_once('@') {
        Some((user, address)) if !user.is_empty() => (Some(user), address),
        Some(_) => return None,
        None => (None, endpoint),
    };
    let (host, port) = if let Some(rest) = address.strip_prefix('[') {
        let (host, suffix) = rest.split_once(']')?;
        if !valid_ipv6(host) {
            return None;
        }
        let port = if suffix.is_empty() {
            None
        } else {
            Some(parse_port(suffix.strip_prefix(':')?)?)
        };
        (host, port)
    } else if valid_ipv6(address) {
        (address, None)
    } else if let Some((host, port)) = address.split_once(':') {
        (host, Some(parse_port(port)?))
    } else {
        (address, None)
    };
    let is_literal_or_alias = |value: &str| {
        !value.is_empty()
            && value
                .chars()
                .all(|ch| ch.is_alphanumeric() || matches!(ch, '.' | '-' | '_'))
    };
    if !(is_literal_or_alias(host) || valid_ipv6(host))
        || username.is_some_and(|name| !is_literal_or_alias(name))
        || endpoint
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    Some(JumpTarget {
        host,
        port,
        username,
    })
}

pub(super) fn parse_jump_route(raw: &str) -> Result<Vec<JumpTarget<'_>>> {
    if raw.trim().is_empty() || raw.trim().eq_ignore_ascii_case("none") {
        return Ok(Vec::new());
    }
    let mut hops = Vec::new();
    for part in raw.split(',') {
        ensure!(
            hops.len() < MAX_SSH_JUMPS,
            "SSH route exceeds {MAX_SSH_JUMPS} jump hosts"
        );
        let token = part.trim();
        let endpoint = parse_jump_target(token)
            .filter(|_| !token.eq_ignore_ascii_case("none"))
            .context("Invalid ProxyJump. Use an SSH alias or [user@]host[:port].")?;
        hops.push(endpoint);
    }
    Ok(hops)
}

pub(super) fn normalize_proxy_jump(value: Option<String>) -> Result<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    if parse_jump_route(&value)?.is_empty() {
        return Ok(None);
    }
    Ok(Some(
        value
            .split(',')
            .map(str::trim)
            .collect::<Vec<_>>()
            .join(","),
    ))
}

pub fn parse_ssh_config_hosts() -> Result<Vec<SaveHostPayload>> {
    let Some(home) = dirs::home_dir() else {
        return Ok(Vec::new());
    };
    parse_user_config(&home, &default_ssh_user())
}

pub(crate) fn parse_selected_ssh_config(path: &Path) -> Result<(Vec<SaveHostPayload>, usize)> {
    let root = path
        .parent()
        .context("Missing SSH config directory")?
        .canonicalize()?;
    let home = dirs::home_dir().unwrap_or_else(|| root.clone());
    parse_config(path, &home, &default_ssh_user(), Some(&root))
}

enum Directive {
    Host(Vec<HostPattern>),
    Match,
    Include(Vec<Directive>),
    Option(String, String),
}

struct HostPattern {
    pattern: Pattern,
    negated: bool,
    alias: Option<String>,
}

impl HostPattern {
    fn parse(value: String) -> Option<Self> {
        let negated = value.starts_with('!');
        let pattern = Pattern::new(&value.trim_start_matches('!').to_ascii_lowercase()).ok()?;
        let alias = (!negated && !value.contains(['*', '?', '['])).then_some(value);
        Some(Self {
            pattern,
            negated,
            alias,
        })
    }
}

struct ConfigReader<'a> {
    home: &'a Path,
    selected_root: Option<&'a Path>,
    visited: Vec<PathBuf>,
    files: usize,
    bytes_remaining: usize,
    lines_remaining: usize,
}

impl ConfigReader<'_> {
    fn load(&mut self, path: &Path) -> Result<Vec<Directive>> {
        let canonical = match path.canonicalize() {
            Ok(path) => path,
            Err(error) if error.kind() == ErrorKind::NotFound && self.selected_root.is_none() => {
                return Ok(Vec::new());
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("Cannot open SSH config {}", path.display()))
            }
        };
        if let Some(root) = self.selected_root {
            ensure!(canonical.starts_with(root), "SSH config Include points outside the selected folder");
        }
        ensure!(
            !self.visited.contains(&canonical),
            "Circular SSH config Include at {}",
            path.display()
        );
        ensure!(
            self.visited.len() < MAX_INCLUDE_DEPTH,
            "SSH config Include depth exceeds {MAX_INCLUDE_DEPTH}"
        );
        ensure!(
            self.files < MAX_CONFIG_FILES,
            "SSH config exceeds {MAX_CONFIG_FILES} included files"
        );
        ensure!(
            canonical.metadata()?.is_file(),
            "SSH config is not a regular file: {}",
            path.display()
        );
        let mut contents = String::new();
        std::fs::File::open(&canonical)?
            .take((self.bytes_remaining + 1) as u64)
            .read_to_string(&mut contents)
            .with_context(|| format!("Cannot read SSH config {}", path.display()))?;
        ensure!(
            contents.len() <= self.bytes_remaining,
            "SSH config exceeds the size limit"
        );
        self.files += 1;
        self.bytes_remaining -= contents.len();
        self.visited.push(canonical);
        let parsed = self.parse(contents.trim_start_matches('\u{feff}'));
        self.visited.pop();
        parsed
    }

    fn parse(&mut self, contents: &str) -> Result<Vec<Directive>> {
        let mut directives = Vec::new();
        for line in contents.lines() {
            let line = line.trim_start();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            ensure!(
                self.lines_remaining > 0,
                "SSH config exceeds {MAX_CONFIG_DIRECTIVES} directives"
            );
            self.lines_remaining -= 1;
            let boundary = line
                .find(|ch: char| ch.is_whitespace() || ch == '=')
                .unwrap_or(line.len());
            let key = line[..boundary].to_ascii_lowercase();
            let value = line[boundary..]
                .trim_start()
                .strip_prefix('=')
                .unwrap_or(&line[boundary..]);
            match key.as_str() {
                "host" => directives.push(Directive::Host(
                    arguments(value)
                        .into_iter()
                        .filter_map(HostPattern::parse)
                        .collect(),
                )),
                "match" => directives.push(Directive::Match),
                "include" => {
                    for spec in arguments(value) {
                        directives.push(Directive::Include(self.include(&spec)?));
                    }
                }
                "hostname" | "user" | "port" | "identityfile" | "proxyjump" | "proxycommand" => {
                    let tokens = arguments(value);
                    if !tokens.is_empty() {
                        directives.push(Directive::Option(key, tokens.join(" ")));
                    }
                }
                _ => {}
            }
        }
        Ok(directives)
    }

    fn include(&mut self, spec: &str) -> Result<Vec<Directive>> {
        let Some(expanded) = expand_env(spec) else {
            return Ok(Vec::new());
        };
        let path = expand_home(&expanded, self.home);
        let (path, glob_pattern) = if let Some(root) = self.selected_root {
            let relative = if path.is_absolute() {
                path.strip_prefix(root)
                    .context("SSH config Include points outside the selected folder")?
            } else {
                &path
            };
            ensure!(
                relative
                    .components()
                    .all(|part| matches!(part, Component::Normal(_) | Component::CurDir)),
                "SSH config Include points outside the selected folder"
            );
            let pattern = PathBuf::from(Pattern::escape(&root.to_string_lossy())).join(relative);
            (root.join(relative), pattern)
        } else {
            // Relative user Includes are relative to ~/.ssh, including when nested.
            let full = self.home.join(".ssh").join(path);
            (full.clone(), full)
        };
        if !expanded.contains(['*', '?', '[']) {
            return self.load(&path);
        }
        // OpenSSH's glob treats consecutive stars as a single wildcard within a component.
        let mut pattern = glob_pattern.to_string_lossy().into_owned();
        while pattern.contains("**") {
            pattern = pattern.replace("**", "*");
        }
        let options = MatchOptions {
            require_literal_separator: true,
            require_literal_leading_dot: true,
            ..MatchOptions::new()
        };
        let mut matches = glob_with(&pattern, options)
            .context("Invalid SSH config Include glob")?
            .take(MAX_CONFIG_FILES + 1)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        matches.sort();
        let mut included = Vec::new();
        for path in matches.into_iter().filter(|path| path.is_file()) {
            included.push(Directive::Include(self.load(&path)?));
        }
        Ok(included)
    }
}

fn arguments(value: &str) -> Vec<String> {
    let mut result = Vec::new();
    let mut token = String::new();
    let mut quoted = false;
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '#' if !quoted => break,
            '"' => quoted = !quoted,
            '\\' if chars
                .peek()
                .is_some_and(|c| matches!(c, '"' | '#' | ' ' | '\t')) =>
            {
                token.push(chars.next().unwrap());
            }
            ch if ch.is_whitespace() && !quoted => {
                if !token.is_empty() {
                    result.push(std::mem::take(&mut token));
                }
            }
            _ => token.push(ch),
        }
    }
    if !quoted && !token.is_empty() {
        result.push(token);
    }
    result
}

fn expand_env(value: &str) -> Option<String> {
    let mut expanded = String::new();
    let mut rest = value;
    while let Some((literal, variable)) = rest.split_once("${") {
        let (name, tail) = variable.split_once('}')?;
        expanded.push_str(literal);
        expanded.push_str(&std::env::var(name).ok()?);
        rest = tail;
    }
    expanded.push_str(rest);
    Some(expanded)
}

fn expand_home(path: &str, home: &Path) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        home.join(rest)
    } else {
        PathBuf::from(path)
    }
}

fn matches_host(patterns: &[HostPattern], alias: &str) -> bool {
    let mut matched = false;
    for pattern in patterns {
        let matching = pattern.pattern.matches(alias);
        if matching && pattern.negated {
            return false;
        }
        matched |= matching;
    }
    matched
}

fn collect_aliases(
    directives: &[Directive],
    aliases: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    for directive in directives {
        match directive {
            Directive::Host(patterns) => {
                for alias in patterns.iter().filter_map(|pattern| pattern.alias.as_ref()) {
                    if seen.insert(alias.to_ascii_lowercase()) {
                        aliases.push(alias.clone());
                    }
                }
            }
            Directive::Include(included) => collect_aliases(included, aliases, seen),
            _ => {}
        }
    }
}

#[derive(Default)]
struct HostSettings<'a> {
    host: Option<&'a str>,
    user: Option<&'a str>,
    port: Option<&'a str>,
    identity: Option<&'a str>,
    proxy: Option<(&'a str, &'a str)>,
    matched_alias: bool,
}

fn apply_directives<'a>(
    directives: &'a [Directive],
    alias: &str,
    mut active: bool,
    settings: &mut HostSettings<'a>,
) {
    for directive in directives {
        match directive {
            Directive::Host(patterns) => {
                active = matches_host(patterns, alias);
                if active
                    && patterns
                        .iter()
                        .filter_map(|p| p.alias.as_ref())
                        .any(|value| value.eq_ignore_ascii_case(alias))
                {
                    settings.matched_alias = true;
                }
            }
            Directive::Match => active = false,
            Directive::Include(included) if active => {
                apply_directives(included, alias, active, settings)
            }
            Directive::Option(key, value) if active => match key.as_str() {
                "hostname" => {
                    settings.host.get_or_insert(value);
                }
                "user" => {
                    settings.user.get_or_insert(value);
                }
                "port" => {
                    settings.port.get_or_insert(value);
                }
                "identityfile" => {
                    settings.identity.get_or_insert(value);
                }
                "proxyjump" | "proxycommand" => {
                    settings.proxy.get_or_insert((key, value));
                }
                _ => {}
            },
            _ => {}
        }
    }
}

fn parse_user_config(home: &Path, local_user: &str) -> Result<Vec<SaveHostPayload>> {
    parse_config(&home.join(".ssh/config"), home, local_user, None).map(|(profiles, _)| profiles)
}

fn parse_config(
    path: &Path,
    home: &Path,
    local_user: &str,
    selected_root: Option<&Path>,
) -> Result<(Vec<SaveHostPayload>, usize)> {
    let mut reader = ConfigReader {
        home,
        selected_root,
        visited: Vec::new(),
        files: 0,
        bytes_remaining: MAX_CONFIG_BYTES,
        lines_remaining: MAX_CONFIG_DIRECTIVES,
    };
    let directives = reader.load(path)?;
    let mut aliases = Vec::new();
    collect_aliases(&directives, &mut aliases, &mut HashSet::new());
    ensure!(
        aliases.len() <= MAX_IMPORTED_HOSTS,
        "SSH config exceeds {MAX_IMPORTED_HOSTS} explicit hosts"
    );
    let mut profiles = Vec::new();
    let explicit_hosts = aliases.len();
    for alias in aliases {
        let mut settings = HostSettings::default();
        apply_directives(
            &directives,
            &alias.to_ascii_lowercase(),
            true,
            &mut settings,
        );
        if !settings.matched_alias {
            continue;
        }
        let proxy_jump = match settings.proxy {
            Some(("proxycommand", value)) if !value.eq_ignore_ascii_case("none") => continue,
            Some(("proxyjump", value)) => match normalize_proxy_jump(Some(value.to_string())) {
                Ok(route) => route,
                Err(_) => continue,
            },
            _ => None,
        };
        let port = match settings.port {
            Some(raw) => match parse_port(raw) {
                Some(port) => port,
                None => continue,
            },
            None => 22,
        };
        let host = settings.host.unwrap_or(&alias).replace("%h", &alias);
        let username = settings.user.unwrap_or(local_user);
        let identity = settings
            .identity
            .filter(|_| selected_root.is_none())
            .filter(|path| !path.eq_ignore_ascii_case("none"))
            .and_then(expand_env)
            .map(|path| expand_home(&path, home).to_string_lossy().into_owned());
        profiles.push(SaveHostPayload {
            id: None,
            label: alias,
            group: "SSH Config".to_string(),
            folder_id: None,
            protocol: HostProtocol::Ssh,
            host,
            port,
            username: username.to_string(),
            auth_type: if identity.is_some() {
                AuthType::Key
            } else {
                AuthType::Agent
            },
            password: None,
            clear_password: None,
            private_key_path: identity,
            passphrase: None,
            clear_passphrase: None,
            ftps_implicit: Some(false),
            default_remote_dir: None,
            proxy_jump,
            color_tag: "#38bdf8".to_string(),
        });
    }
    let skipped = explicit_hosts - profiles.len();
    Ok((profiles, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn imports_includes_and_respects_proxyjump_priority_and_host_patterns() {
        let home = std::env::temp_dir().join(format!("hopslate-config-{}", Uuid::new_v4()));
        let ssh = home.join(".ssh");
        fs::create_dir_all(ssh.join("config.d")).unwrap();
        fs::write(
            ssh.join("config"),
            r#"Include config.d/*.conf
Host web queue
  HostName %h.internal.test
  Include "user.d/*.conf"
  ProxyJump bastion,ssh://ops@[2001:db8::5]:2222
  IdentityFile "~/.ssh/key #1"
Host direct
  ProxyJump none
Host unsupported
  ProxyCommand /usr/bin/false
Host * !direct
  User default-user
  Port 22
"#,
        )
        .unwrap();
        fs::write(
            ssh.join("config.d/05-bastion.conf"),
            "Host bastion\nInclude bastion.conf\n",
        )
        .unwrap();
        fs::write(
            ssh.join("bastion.conf"),
            "HostName bastion.example.test\nUser admin\nPort = 2022\n",
        )
        .unwrap();
        fs::create_dir(ssh.join("user.d")).unwrap();
        fs::write(
            ssh.join("user.d/10-other.conf"),
            "Host unrelated\nUser never\n",
        )
        .unwrap();
        fs::write(ssh.join("user.d/20-user.conf"), "User deploy\n").unwrap();

        let profiles = parse_user_config(&home, "local-user").unwrap();
        let aliases: Vec<&str> = profiles
            .iter()
            .map(|profile| profile.label.as_str())
            .collect();
        assert_eq!(aliases, ["bastion", "web", "queue", "direct"]);
        assert_eq!(profiles[0].host, "bastion.example.test");
        assert_eq!(profiles[0].port, 2022);
        assert_eq!(profiles[0].username, "admin");
        assert_eq!(profiles[1].username, "deploy");
        assert_eq!(profiles[1].host, "web.internal.test");
        assert_eq!(
            profiles[1].proxy_jump.as_deref(),
            Some("bastion,ssh://ops@[2001:db8::5]:2222")
        );
        assert_eq!(
            Path::new(profiles[1].private_key_path.as_deref().unwrap()),
            ssh.join("key #1")
        );
        assert_eq!(profiles[3].username, "local-user");
        assert!(profiles[3].proxy_jump.is_none());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn rejects_circular_includes() {
        let home = std::env::temp_dir().join(format!("hopslate-config-{}", Uuid::new_v4()));
        let ssh = home.join(".ssh");
        fs::create_dir_all(&ssh).unwrap();
        fs::write(ssh.join("config"), "Include nested\n").unwrap();
        fs::write(ssh.join("nested"), "Include config\n").unwrap();
        assert!(parse_user_config(&home, "local-user")
            .unwrap_err()
            .to_string()
            .contains("Circular"));
        fs::remove_dir_all(home).unwrap();
    }
}

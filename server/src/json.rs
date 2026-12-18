//! The request body, parsed the way the original Bun server's `req.json()` did it, and the response
//! body, written the way `JSON.stringify` does it.
//!
//! The parser is small on purpose instead of a general JSON library: it keeps only the fields the
//! server reads (`since`, `changes`, `wait`, `create`, and `id`, `t`, `data` of each change) and
//! checks everything else for syntax only, without building it and without recursion, so any
//! nesting depth that fits in the body limit is accepted, as in JavaScript. Where JavaScript and a
//! general JSON library differ, it does what JavaScript does:
//! - a leading byte order mark is skipped and invalid UTF-8 becomes U+FFFD (like `TextDecoder`);
//! - an unpaired surrogate escape (`"\ud800"`) is accepted; it becomes U+FFFD, which is what the
//!   old server stored for it in SQLite;
//! - numbers are IEEE doubles, so `1.0` and `1e3` are integers, and `1e400` is valid (Infinity);
//! - a key that occurs twice takes its last value;
//! - `wait` and `create` count by JavaScript truthiness.

pub const MAX_CHANGES: usize = 2_000; // per request; clients send at most 300
pub const MAX_DATA: usize = 20_000; // UTF-16 code units per sealed record (JavaScript string length)
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, PartialEq)]
pub struct Change {
    pub id: String,
    pub t: i64,
    pub data: String,
}

#[derive(Debug, PartialEq)]
pub struct Body {
    pub since: i64,
    pub changes: Vec<Change>,
    pub wait: bool,
    pub create: bool,
}

/// Parses and validates a request body. `None` is the server's 400 "bad request".
pub fn parse_body(raw: &[u8]) -> Option<Body> {
    let raw = raw.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(raw);
    let text = String::from_utf8_lossy(raw);
    let mut p = Parser { s: text.as_bytes(), pos: 0 };
    let body = p.top()?;
    p.ws();
    if p.pos != p.s.len() {
        return None;
    }
    Some(body)
}

/// `Number.isSafeInteger`
pub fn safe_int(x: f64) -> Option<i64> {
    (x.is_finite() && x.trunc() == x && x.abs() <= MAX_SAFE).then_some(x as i64)
}

/// A value the server looks at; everything it does not need to look into is `Other`.
enum Val {
    Num(f64),
    Str(String),
    Other { truthy: bool },
}

impl Val {
    fn truthy(&self) -> bool {
        match self {
            Val::Num(n) => *n != 0.0 && !n.is_nan(),
            Val::Str(s) => !s.is_empty(),
            Val::Other { truthy } => *truthy,
        }
    }
}

/// The value of `changes`: an array of valid changes, or something that fails validation.
enum Changes {
    Valid(Vec<Change>),
    Invalid,
}

struct Parser<'a> {
    s: &'a [u8],
    pos: usize,
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.s.get(self.pos).copied()
    }
    fn ws(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }
    fn eat(&mut self, b: u8) -> bool {
        let hit = self.peek() == Some(b);
        if hit {
            self.pos += 1;
        }
        hit
    }
    fn expect(&mut self, b: u8) -> Option<()> {
        self.eat(b).then_some(())
    }

    /// The top-level value. Anything but an object is a bad request, so other values need no parsing.
    fn top(&mut self) -> Option<Body> {
        self.ws();
        self.expect(b'{')?;
        let (mut since, mut changes, mut wait, mut create) = (None, None, None, None);
        self.members(|p, key| {
            match key.as_str() {
                "since" => since = Some(p.scalar_or_skip()?),
                "wait" => wait = Some(p.scalar_or_skip()?.truthy()),
                "create" => create = Some(p.scalar_or_skip()?.truthy()),
                "changes" => changes = Some(p.changes()?),
                _ => p.skip_value()?,
            }
            Some(())
        })?;
        let since = match since {
            None => 0,
            Some(Val::Num(n)) => safe_int(n)?,
            Some(_) => return None,
        };
        let changes = match changes {
            None => Vec::new(),
            Some(Changes::Valid(v)) => v,
            Some(Changes::Invalid) => return None,
        };
        Some(Body { since, changes, wait: wait.unwrap_or(false), create: create.unwrap_or(false) })
    }

    /// The members of an object whose `{` has been read, up to and including its `}`.
    fn members(&mut self, mut each: impl FnMut(&mut Self, String) -> Option<()>) -> Option<()> {
        self.ws();
        if self.eat(b'}') {
            return Some(());
        }
        loop {
            self.ws();
            let key = self.string()?;
            self.ws();
            self.expect(b':')?;
            self.ws();
            each(self, key)?;
            self.ws();
            if self.eat(b'}') {
                return Some(());
            }
            self.expect(b',')?;
        }
    }

    fn changes(&mut self) -> Option<Changes> {
        if !self.eat(b'[') {
            self.skip_value()?;
            return Some(Changes::Invalid);
        }
        let mut list = Some(Vec::new()); // None once the array is known to be invalid; then only check syntax
        self.ws();
        if self.eat(b']') {
            return Some(Changes::Valid(Vec::new()));
        }
        loop {
            self.ws();
            let change = self.change()?;
            match (&mut list, change) {
                (Some(l), Some(c)) if l.len() < MAX_CHANGES => l.push(c),
                _ => list = None,
            }
            self.ws();
            if self.eat(b']') {
                break;
            }
            self.expect(b',')?;
        }
        Some(list.map_or(Changes::Invalid, Changes::Valid))
    }

    /// One element of `changes`: `Some(None)` when it is valid JSON but not a valid change.
    fn change(&mut self) -> Option<Option<Change>> {
        if !self.eat(b'{') {
            self.skip_value()?;
            return Some(None);
        }
        let (mut id, mut t, mut data) = (None, None, None);
        self.members(|p, key| {
            match key.as_str() {
                "id" => id = Some(p.scalar_or_skip()?),
                "t" => t = Some(p.scalar_or_skip()?),
                "data" => data = Some(p.scalar_or_skip()?),
                _ => p.skip_value()?,
            }
            Some(())
        })?;
        let ok = || {
            let Some(Val::Str(id)) = id else { return None };
            let Some(Val::Num(t)) = t else { return None };
            let Some(Val::Str(data)) = data else { return None };
            let id_ok = (20..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
            let data_ok = data.encode_utf16().count() < MAX_DATA;
            (id_ok && data_ok).then_some(Change { id, t: safe_int(t)?, data })
        };
        Some(ok())
    }

    /// A string or number is kept; containers and literals are checked and reduced to their truthiness.
    fn scalar_or_skip(&mut self) -> Option<Val> {
        match self.peek()? {
            b'"' => Some(Val::Str(self.string()?)),
            b'-' | b'0'..=b'9' => Some(Val::Num(self.number()?)),
            b'n' => self.word(b"null").map(|_| Val::Other { truthy: false }),
            b'f' => self.word(b"false").map(|_| Val::Other { truthy: false }),
            b't' => self.word(b"true").map(|_| Val::Other { truthy: true }),
            b'{' | b'[' => self.skip_value().map(|_| Val::Other { truthy: true }),
            _ => None,
        }
    }

    fn word(&mut self, w: &[u8]) -> Option<()> {
        let hit = self.s[self.pos..].starts_with(w);
        if hit {
            self.pos += w.len();
        }
        hit.then_some(())
    }

    fn number(&mut self) -> Option<f64> {
        let start = self.pos;
        self.eat(b'-');
        let digits = |p: &mut Self| {
            let n = p.s[p.pos..].iter().take_while(|b| b.is_ascii_digit()).count();
            p.pos += n;
            n
        };
        match self.peek()? {
            b'0' => self.pos += 1,
            b'1'..=b'9' => {
                digits(self);
            }
            _ => return None,
        }
        if self.eat(b'.') && digits(self) == 0 {
            return None;
        }
        if self.eat(b'e') || self.eat(b'E') {
            if !self.eat(b'+') {
                self.eat(b'-');
            }
            if digits(self) == 0 {
                return None;
            }
        }
        // Rust's float parsing rounds correctly, like JavaScript's; too large is infinity in both.
        std::str::from_utf8(&self.s[start..self.pos]).ok()?.parse().ok()
    }

    fn hex4(&mut self) -> Option<u32> {
        let h = self.s.get(self.pos..self.pos + 4)?;
        let h = std::str::from_utf8(h).ok()?;
        if !h.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.pos += 4;
        u32::from_str_radix(h, 16).ok()
    }

    /// A string at the current position, with its quotes.
    fn string(&mut self) -> Option<String> {
        self.expect(b'"')?;
        let mut out = Vec::new();
        loop {
            let run = self.s[self.pos..].iter().take_while(|&&b| b >= 0x20 && b != b'"' && b != b'\\').count();
            out.extend_from_slice(&self.s[self.pos..self.pos + run]);
            self.pos += run;
            match self.peek()? {
                b'"' => {
                    self.pos += 1;
                    // Only whole UTF-8 sequences were copied and escapes push whole chars.
                    return String::from_utf8(out).ok();
                }
                b'\\' => {
                    self.pos += 1;
                    let c = match self.peek()? {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => {
                            self.pos += 1;
                            let u = self.hex4()?;
                            let c = self.unit(u);
                            let mut buf = [0; 4];
                            out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
                            continue;
                        }
                        _ => return None,
                    };
                    self.pos += 1;
                    out.push(c as u8);
                }
                _ => return None, // a control character
            }
        }
    }

    /// The character for a `\uXXXX` escape, taking a following low surrogate escape with it.
    fn unit(&mut self, u: u32) -> char {
        if (0xD800..0xDC00).contains(&u) && self.s[self.pos..].starts_with(b"\\u") {
            let save = self.pos;
            self.pos += 2;
            match self.hex4() {
                Some(lo) if (0xDC00..0xE000).contains(&lo) => {
                    return char::from_u32(0x10000 + ((u - 0xD800) << 10) + (lo - 0xDC00)).unwrap_or('\u{FFFD}');
                }
                _ => self.pos = save,
            }
        }
        char::from_u32(u).unwrap_or('\u{FFFD}')
    }

    fn skip_string(&mut self) -> Option<()> {
        self.expect(b'"')?;
        loop {
            let run = self.s[self.pos..].iter().take_while(|&&b| b >= 0x20 && b != b'"' && b != b'\\').count();
            self.pos += run;
            match self.peek()? {
                b'"' => {
                    self.pos += 1;
                    return Some(());
                }
                b'\\' => {
                    self.pos += 1;
                    match self.peek()? {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => self.pos += 1,
                        b'u' => {
                            self.pos += 1;
                            self.hex4()?;
                        }
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
    }

    /// Checks one value of any depth without building it, iteratively.
    fn skip_value(&mut self) -> Option<()> {
        let mut open: Vec<bool> = Vec::new(); // true: object, false: array
        loop {
            self.ws();
            match self.peek()? {
                b'{' => {
                    self.pos += 1;
                    self.ws();
                    if !self.eat(b'}') {
                        open.push(true);
                        self.skip_string()?;
                        self.ws();
                        self.expect(b':')?;
                        continue;
                    }
                }
                b'[' => {
                    self.pos += 1;
                    self.ws();
                    if !self.eat(b']') {
                        open.push(false);
                        continue;
                    }
                }
                b'"' => self.skip_string()?,
                b'-' | b'0'..=b'9' => {
                    self.number()?;
                }
                b'n' => self.word(b"null")?,
                b't' => self.word(b"true")?,
                b'f' => self.word(b"false")?,
                _ => return None,
            }
            // A value is complete: close what ends here, or go on with the next element.
            loop {
                let Some(&object) = open.last() else { return Some(()) };
                self.ws();
                if self.eat(b',') {
                    if object {
                        self.ws();
                        self.skip_string()?;
                        self.ws();
                        self.expect(b':')?;
                    }
                    break;
                }
                self.expect(if object { b'}' } else { b']' })?;
                open.pop();
            }
        }
    }
}

/// Appends `s` as a JSON string, escaped as `JSON.stringify` does.
pub fn push_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: &str) -> String {
        format!("{n:x<43}")
    }
    fn ok(s: &str) -> Body {
        parse_body(s.as_bytes()).unwrap_or_else(|| panic!("rejected: {s}"))
    }
    fn bad(s: &str) {
        assert_eq!(parse_body(s.as_bytes()), None, "accepted: {s}");
    }

    #[test]
    fn defaults_and_fields() {
        assert_eq!(ok("{}"), Body { since: 0, changes: vec![], wait: false, create: false });
        let b = ok(&format!(r#" {{"since":5,"wait":true,"create":1,"changes":[{{"id":"{}","t":-3,"data":"x","extra":[1]}}]}} "#, id("a")));
        assert_eq!(b.since, 5);
        assert!(b.wait && b.create);
        assert_eq!(b.changes, vec![Change { id: id("a"), t: -3, data: "x".into() }]);
    }

    #[test]
    fn not_an_object() {
        for s in ["", " ", "[]", "null", "1", "\"x\"", "true", "not json", "{", "{}x", "{} {}", "{,}", r#"{"a":1,}"#] {
            bad(s);
        }
    }

    #[test]
    fn since_is_a_safe_integer_number() {
        assert_eq!(ok(r#"{"since":1.0e0}"#).since, 1);
        assert_eq!(ok(r#"{"since":-0}"#).since, 0);
        assert_eq!(ok(r#"{"since":-5}"#).since, -5);
        assert_eq!(ok(r#"{"since":9007199254740991}"#).since, 9_007_199_254_740_991);
        assert_eq!(ok(r#"{"since":9007199254740990.6}"#).since, 9_007_199_254_740_991); // rounds as in JavaScript
        for s in ["\"0\"", "1.5", "null", "true", "[]", "{}", "9007199254740992", "1e400", "01", "+1", ".5", "1.", "-", "1e"] {
            bad(&format!(r#"{{"since":{s}}}"#));
        }
    }

    #[test]
    fn truthiness() {
        for (v, want) in [
            ("0", false),
            ("-0", false),
            ("0.0", false),
            ("\"\"", false),
            ("null", false),
            ("false", false),
            ("1", true),
            ("\"0\"", true),
            ("\"x\"", true),
            ("[]", true),
            ("{}", true),
            ("true", true),
            ("1e400", true),
        ] {
            let b = ok(&format!(r#"{{"wait":{v},"create":{v}}}"#));
            assert_eq!((b.wait, b.create), (want, want), "{v}");
        }
    }

    #[test]
    fn last_key_wins() {
        assert_eq!(ok(r#"{"since":2,"since":0}"#).since, 0);
        assert_eq!(ok(r#"{"changes":5,"changes":[]}"#).changes, vec![]);
        bad(r#"{"changes":[],"changes":5}"#);
        let c = ok(&format!(r#"{{"changes":[{{"id":1,"id":"{}","t":1,"data":""}}]}}"#, id("b")));
        assert_eq!(c.changes[0].id, id("b"));
    }

    #[test]
    fn change_validation() {
        let good = |c: &str| ok(&format!(r#"{{"changes":[{c}]}}"#));
        let reject = |c: &str| bad(&format!(r#"{{"changes":[{c}]}}"#));
        good(&format!(r#"{{"id":"{}","t":1,"data":""}}"#, "a".repeat(20)));
        good(&format!(r#"{{"id":"{}","t":1e3,"data":""}}"#, "A_-9".repeat(16)));
        reject(&format!(r#"{{"id":"{}","t":1,"data":""}}"#, "a".repeat(19)));
        reject(&format!(r#"{{"id":"{}","t":1,"data":""}}"#, "a".repeat(65)));
        reject(&format!(r#"{{"id":"{}","t":1,"data":""}}"#, "é".repeat(20)));
        reject(&format!(r#"{{"id":"{}x","t":1,"data":""}}"#, "a\\n".repeat(10)));
        reject(&format!(r#"{{"id":"{}","t":"1","data":""}}"#, id("c")));
        reject(&format!(r#"{{"id":"{}","t":1.5,"data":""}}"#, id("c")));
        reject(&format!(r#"{{"id":"{}","t":1,"data":5}}"#, id("c")));
        reject(&format!(r#"{{"id":"{}","t":1}}"#, id("c")));
        for v in ["null", "[]", "1", "\"s\""] {
            reject(v);
        }
        // data length counts UTF-16 code units, like a JavaScript string
        good(&format!(r#"{{"id":"{}","t":1,"data":"{}"}}"#, id("d"), "x".repeat(MAX_DATA - 1)));
        reject(&format!(r#"{{"id":"{}","t":1,"data":"{}"}}"#, id("d"), "x".repeat(MAX_DATA)));
        good(&format!(r#"{{"id":"{}","t":1,"data":"{}"}}"#, id("d"), "€".repeat(MAX_DATA - 1)));
        reject(&format!(r#"{{"id":"{}","t":1,"data":"{}"}}"#, id("d"), "😀".repeat(MAX_DATA / 2)));
        good(&format!(r#"{{"id":"{}","t":1,"data":"{}x"}}"#, id("d"), "😀".repeat(MAX_DATA / 2 - 1)));
    }

    #[test]
    fn at_most_2000_changes() {
        let one = |i: usize| format!(r#"{{"id":"{}","t":1,"data":""}}"#, id(&i.to_string()));
        let list = |n: usize| (0..n).map(one).collect::<Vec<_>>().join(",");
        assert_eq!(ok(&format!(r#"{{"changes":[{}]}}"#, list(MAX_CHANGES))).changes.len(), MAX_CHANGES);
        bad(&format!(r#"{{"changes":[{}]}}"#, list(MAX_CHANGES + 1)));
    }

    #[test]
    fn strings_as_javascript_reads_them() {
        let data = |raw: &str| ok(&format!(r#"{{"changes":[{{"id":"{}","t":1,"data":"{raw}"}}]}}"#, id("s"))).changes.remove(0).data;
        assert_eq!(data(r#"\"\\\/\b\f\n\r\t\u0041\u00e9"#), "\"\\/\u{8}\u{c}\n\r\tAé");
        assert_eq!(data(r"\ud83d\ude00"), "😀");
        assert_eq!(data(r"\ud800x"), "\u{FFFD}x");
        assert_eq!(data(r"\udc00"), "\u{FFFD}");
        assert_eq!(data(r"\ud800\ud800\udc00"), "\u{FFFD}𐀀");
        assert_eq!(data(r"\ud800\u0041"), "\u{FFFD}A");
        for raw in [r"\q", r"\u12", r"\u12G4", "a\tb", "a\nb", "a\u{1}b"] {
            bad(&format!(r#"{{"x":"{raw}"}}"#));
            bad(&format!(r#"{{"changes":[{{"id":"{}","t":1,"data":"{raw}"}}]}}"#, id("s")));
        }
    }

    #[test]
    fn bytes_as_textdecoder_reads_them() {
        assert_eq!(parse_body(b"\xEF\xBB\xBF{\"since\":3}").unwrap().since, 3);
        bad("\u{FEFF}\u{FEFF}{}"); // only one byte order mark is skipped
        let raw = [&b"{\"changes\":[{\"id\":\""[..], id("u").as_bytes(), b"\",\"t\":1,\"data\":\"\xff\xfe\"}]}"].concat();
        assert_eq!(parse_body(&raw).unwrap().changes[0].data, "\u{FFFD}\u{FFFD}");
    }

    #[test]
    fn any_depth_and_odd_but_valid_json() {
        let deep = |n: usize| format!(r#"{{"since":1,"x":{}{}}}"#, "[".repeat(n), "]".repeat(n));
        assert_eq!(ok(&deep(1_000_000)).since, 1);
        bad(&format!(r#"{{"x":{}{}}}"#, "[".repeat(10), "]".repeat(9)));
        let odd = r#"{"x":{"a":[1,-2.5e-3,true,false,null,"s",{}],"b":{"c":{}}},"y":1e400,"__proto__":{"since":5}}"#;
        assert_eq!(ok(odd).since, 0);
        assert_eq!(ok(" \t\r\n{ \"since\" : 7 } \n").since, 7);
    }

    #[test]
    fn writes_strings_like_json_stringify() {
        let mut s = String::new();
        push_str(&mut s, "a\"b\\c\u{8}\u{c}\n\r\t\u{1}\u{1f}\u{7f}é/\u{FFFD}😀");
        assert_eq!(s, "\"a\\\"b\\\\c\\b\\f\\n\\r\\t\\u0001\\u001f\u{7f}é/\u{FFFD}😀\"");
    }

    #[test]
    fn safe_integers() {
        assert_eq!(safe_int(-0.0), Some(0));
        assert_eq!(safe_int(MAX_SAFE), Some(9_007_199_254_740_991));
        assert_eq!(safe_int(-MAX_SAFE), Some(-9_007_199_254_740_991));
        assert_eq!(safe_int(MAX_SAFE + 1.0), None);
        assert_eq!(safe_int(f64::INFINITY), None);
        assert_eq!(safe_int(f64::NAN), None);
        assert_eq!(safe_int(0.5), None);
    }
}

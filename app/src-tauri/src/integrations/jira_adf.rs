//! Atlassian Document Format (Jira Cloud's rich text) to Markdown and back from plain,
//! Markdown-ish text. Only the common nodes get Markdown syntax (paragraphs, headings, lists,
//! code, quotes, links, emphasis); anything else is reduced to its plain text.

use serde_json::{json, Value};

// ---------- ADF → Markdown ----------

/// Markdown of an ADF document (or of any ADF node). `null` and non-objects give "".
pub fn to_markdown(doc: &Value) -> String {
    let mut blocks = Vec::new();
    if doc.get("type").and_then(Value::as_str) == Some("doc") {
        for n in children(doc) {
            push_block(&mut blocks, block(n));
        }
    } else if doc.is_object() {
        push_block(&mut blocks, block(doc));
    }
    blocks.join("\n\n")
}

fn push_block(blocks: &mut Vec<String>, b: String) {
    if !b.trim().is_empty() {
        blocks.push(b);
    }
}

fn children(n: &Value) -> &[Value] {
    n.get("content")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

fn kind(n: &Value) -> &str {
    n.get("type").and_then(Value::as_str).unwrap_or("")
}

fn attr<'a>(n: &'a Value, name: &str) -> Option<&'a Value> {
    n.get("attrs").and_then(|a| a.get(name))
}

fn attr_str<'a>(n: &'a Value, name: &str) -> Option<&'a str> {
    attr(n, name).and_then(Value::as_str)
}

fn blocks_of(n: &Value, sep: &str) -> String {
    let mut out = Vec::new();
    for c in children(n) {
        push_block(&mut out, block(c));
    }
    out.join(sep)
}

fn block(n: &Value) -> String {
    match kind(n) {
        "paragraph" => inline_of(n),
        "heading" => {
            let level = attr(n, "level").and_then(Value::as_u64).unwrap_or(1).clamp(1, 6) as usize;
            format!("{} {}", "#".repeat(level), inline_of(n).replace('\n', " "))
        }
        "bulletList" => list(n, None),
        "orderedList" => list(n, Some(attr(n, "order").and_then(Value::as_u64).unwrap_or(1))),
        "codeBlock" => {
            let lang = attr_str(n, "language").unwrap_or("");
            let code = plain_text(n);
            let fence = if code.contains("```") { "````" } else { "```" };
            format!("{fence}{lang}\n{}\n{fence}", code.trim_end_matches('\n'))
        }
        "blockquote" => blocks_of(n, "\n\n")
            .lines()
            .map(|l| {
                if l.is_empty() {
                    ">".to_string()
                } else {
                    format!("> {l}")
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        "rule" => "---".into(),
        "panel" | "expand" | "nestedExpand" | "layoutSection" | "layoutColumn" | "doc" | "bodiedExtension" => {
            let inner = blocks_of(n, "\n\n");
            match attr_str(n, "title").filter(|t| !t.is_empty()) {
                Some(title) if kind(n) != "panel" => format!("**{title}**\n\n{inner}"),
                _ => inner,
            }
        }
        "table" => children(n)
            .iter()
            .map(|row| {
                children(row)
                    .iter()
                    .map(|cell| plain_text(cell).replace('\n', " ").trim().to_string())
                    .collect::<Vec<_>>()
                    .join(" | ")
            })
            .filter(|r| !r.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        "mediaSingle" | "mediaGroup" | "media" => String::new(),
        // Inline content where a block was expected, and unknown blocks: their text.
        _ if is_inline(n) => inline(n),
        _ => {
            let inner = blocks_of(n, "\n\n");
            if inner.is_empty() {
                plain_text(n)
            } else {
                inner
            }
        }
    }
}

fn is_inline(n: &Value) -> bool {
    matches!(
        kind(n),
        "text" | "hardBreak" | "mention" | "emoji" | "inlineCard" | "date" | "status" | "placeholder"
    )
}

/// A list; nested lines are indented under the item's text.
fn list(n: &Value, start: Option<u64>) -> String {
    let mut out = Vec::new();
    for (i, item) in children(n).iter().enumerate() {
        let marker = match start {
            Some(s) => format!("{}. ", s + i as u64),
            None => "- ".to_string(),
        };
        let pad = " ".repeat(marker.len());
        // Paragraphs of an item stay together (tight list), nested lists follow directly.
        let body = if kind(item) == "listItem" {
            blocks_of(item, "\n")
        } else {
            block(item)
        };
        let mut lines = body.lines();
        let first = lines.next().unwrap_or("");
        let mut text = format!("{marker}{first}");
        for l in lines {
            text.push('\n');
            if !l.is_empty() {
                text.push_str(&pad);
                text.push_str(l);
            }
        }
        out.push(text);
    }
    out.join("\n")
}

fn inline_of(n: &Value) -> String {
    children(n).iter().map(inline).collect::<String>()
}

fn inline(n: &Value) -> String {
    match kind(n) {
        "text" => {
            let text = n.get("text").and_then(Value::as_str).unwrap_or("");
            marked(
                text,
                n.get("marks")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
            )
        }
        "hardBreak" => "\n".into(),
        // No names: descriptions land in a ticket file meant to be committed.
        "mention" => "@user".into(),
        "emoji" => attr_str(n, "text")
            .or_else(|| attr_str(n, "shortName"))
            .unwrap_or("")
            .to_string(),
        "inlineCard" | "blockCard" => attr_str(n, "url").map(|u| format!("<{u}>")).unwrap_or_default(),
        "status" => attr_str(n, "text").map(|t| format!("[{t}]")).unwrap_or_default(),
        "date" => attr(n, "timestamp")
            .map(|t| match t {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .unwrap_or_default(),
        _ => plain_text(n),
    }
}

fn marked(text: &str, marks: &[Value]) -> String {
    if text.is_empty() {
        return String::new();
    }
    let has = |k: &str| marks.iter().any(|m| kind(m) == k);
    if has("code") {
        let tick = if text.contains('`') { "``" } else { "`" };
        let t = format!("{tick}{text}{tick}");
        return match marks
            .iter()
            .find(|m| kind(m) == "link")
            .and_then(|m| attr_str(m, "href"))
        {
            Some(href) => format!("[{t}]({href})"),
            None => t,
        };
    }
    // Emphasis must hug the text: leading and trailing spaces stay outside.
    let core = text.trim();
    if core.is_empty() {
        return text.to_string();
    }
    let lead = &text[..text.len() - text.trim_start().len()];
    let trail = &text[text.trim_end().len()..];
    let mut t = core.to_string();
    if has("strike") {
        t = format!("~~{t}~~");
    }
    if has("em") {
        t = format!("*{t}*");
    }
    if has("strong") {
        t = format!("**{t}**");
    }
    if let Some(href) = marks
        .iter()
        .find(|m| kind(m) == "link")
        .and_then(|m| attr_str(m, "href"))
    {
        t = format!("[{t}]({href})");
    }
    format!("{lead}{t}{trail}")
}

/// All text below a node, line breaks kept, paragraphs on lines of their own.
pub fn plain_text(n: &Value) -> String {
    match kind(n) {
        "text" => n.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
        "hardBreak" => "\n".into(),
        _ if is_inline(n) => inline(n),
        _ => {
            let parts: Vec<String> = children(n).iter().map(plain_text).collect();
            let inline_only = children(n).iter().all(is_inline);
            parts.join(if inline_only { "" } else { "\n" })
        }
    }
}

// ---------- plain text → ADF ----------

/// An ADF document from plain text with a little Markdown: blank lines separate paragraphs,
/// `#` headings, `-`/`*` and `1.` lists, fenced code blocks, `> ` quotes; inline `code`,
/// **bold**, *emphasis* and [links](https://…).
pub fn from_text(text: &str) -> Value {
    let lines: Vec<&str> = text.lines().collect();
    let mut content = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim_start();
        if trimmed.is_empty() {
            i += 1;
        } else if let Some(lang) = trimmed.strip_prefix("```") {
            let mut code = Vec::new();
            i += 1;
            while i < lines.len() && !lines[i].trim_start().starts_with("```") {
                code.push(lines[i]);
                i += 1;
            }
            i += 1; // closing fence
            let mut node = json!({ "type": "codeBlock", "content": [] });
            if !lang.trim().is_empty() {
                node["attrs"] = json!({ "language": lang.trim() });
            }
            if !code.is_empty() {
                node["content"] = json!([{ "type": "text", "text": code.join("\n") }]);
            }
            content.push(node);
        } else if let Some((level, rest)) = heading(trimmed) {
            content.push(json!({ "type": "heading", "attrs": { "level": level }, "content": inline_nodes(rest) }));
            i += 1;
        } else if bullet(trimmed).is_some() || ordered(trimmed).is_some() {
            let is_ordered = ordered(trimmed).is_some();
            let mut items = Vec::new();
            while i < lines.len() {
                let t = lines[i].trim_start();
                let item = if is_ordered { ordered(t) } else { bullet(t) };
                let Some(item) = item else { break };
                items.push(json!({ "type": "listItem", "content": [paragraph(item)] }));
                i += 1;
            }
            content.push(json!({ "type": if is_ordered { "orderedList" } else { "bulletList" }, "content": items }));
        } else if trimmed.starts_with('>') {
            let mut quoted = Vec::new();
            while i < lines.len() && lines[i].trim_start().starts_with('>') {
                let q = lines[i].trim_start().trim_start_matches('>');
                quoted.push(q.strip_prefix(' ').unwrap_or(q));
                i += 1;
            }
            let inner = from_text(&quoted.join("\n"));
            content.push(json!({ "type": "blockquote", "content": inner["content"] }));
        } else {
            let mut para = Vec::new();
            while i < lines.len() {
                let t = lines[i].trim_start();
                if t.is_empty()
                    || t.starts_with("```")
                    || heading(t).is_some()
                    || (!para.is_empty() && (bullet(t).is_some() || ordered(t).is_some() || t.starts_with('>')))
                {
                    break;
                }
                para.push(lines[i].trim_end());
                i += 1;
            }
            content.push(paragraph(&para.join("\n")));
        }
    }
    json!({ "type": "doc", "version": 1, "content": content })
}

fn heading(line: &str) -> Option<(usize, &str)> {
    let level = line.chars().take_while(|c| *c == '#').count();
    if (1..=6).contains(&level) {
        line[level..].strip_prefix(' ').map(|r| (level, r.trim()))
    } else {
        None
    }
}

fn bullet(line: &str) -> Option<&str> {
    line.strip_prefix("- ").or_else(|| line.strip_prefix("* "))
}

fn ordered(line: &str) -> Option<&str> {
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if digits == 0 {
        return None;
    }
    line[digits..].strip_prefix(". ")
}

fn paragraph(text: &str) -> Value {
    let mut content = Vec::new();
    for (i, line) in text.split('\n').enumerate() {
        if i > 0 {
            content.push(json!({ "type": "hardBreak" }));
        }
        content.extend(inline_nodes(line));
    }
    json!({ "type": "paragraph", "content": content })
}

fn text_node(text: &str, marks: Vec<Value>) -> Value {
    if marks.is_empty() {
        json!({ "type": "text", "text": text })
    } else {
        json!({ "type": "text", "text": text, "marks": marks })
    }
}

/// Inline Markdown: `code`, **bold**, *em*, [text](url). Unclosed markers stay literal.
fn inline_nodes(s: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut plain = String::new();
    let mut rest = s;
    let flush = |plain: &mut String, out: &mut Vec<Value>| {
        if !plain.is_empty() {
            out.push(text_node(plain, vec![]));
            plain.clear();
        }
    };
    while let Some(c) = rest.chars().next() {
        if c == '`' {
            if let Some(end) = rest[1..].find('`') {
                flush(&mut plain, &mut out);
                out.push(text_node(&rest[1..1 + end], vec![json!({ "type": "code" })]));
                rest = &rest[end + 2..];
                continue;
            }
        } else if let Some(inner) = rest.strip_prefix("**") {
            if let Some(end) = inner.find("**").filter(|e| *e > 0) {
                flush(&mut plain, &mut out);
                out.push(text_node(&inner[..end], vec![json!({ "type": "strong" })]));
                rest = &inner[end + 2..];
                continue;
            }
        } else if c == '*' {
            if let Some(end) = rest[1..].find('*').filter(|e| *e > 0) {
                flush(&mut plain, &mut out);
                out.push(text_node(&rest[1..1 + end], vec![json!({ "type": "em" })]));
                rest = &rest[end + 2..];
                continue;
            }
        } else if c == '[' {
            if let Some((label, href, len)) = link(rest) {
                flush(&mut plain, &mut out);
                out.push(text_node(
                    label,
                    vec![json!({ "type": "link", "attrs": { "href": href } })],
                ));
                rest = &rest[len..];
                continue;
            }
        }
        plain.push(c);
        rest = &rest[c.len_utf8()..];
    }
    flush(&mut plain, &mut out);
    out
}

/// `[label](https://…)` at the start of `s`: label, href and the length consumed.
fn link(s: &str) -> Option<(&str, &str, usize)> {
    let close = s.find("](")?;
    let label = &s[1..close];
    let after = &s[close + 2..];
    let end = after.find(')')?;
    let href = &after[..end];
    if label.is_empty() || !(href.starts_with("https://") || href.starts_with("http://")) || href.contains(' ') {
        return None;
    }
    Some((label, href, close + 2 + end + 1))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_a_description_to_markdown() {
        let doc: Value = serde_json::from_str(include_str!("fixtures/jira_adf.json")).unwrap();
        let md = to_markdown(&doc);
        let expected = "\
## Goal

The checkout must reject **invalid** postcodes and show *why*. See [the spec](https://example.com/spec) and `validate()`.
Second line after a break.

- Postcode has 5 digits
- Street is required
  1. Not empty
  2. No only-digits

```ts
validate(form);
```

> Mentioned by @user

---

Plain text inside an unknown node

Field | Rule
Postcode | 5 digits

<https://example.atlassian.net/browse/DEMO-1>";
        assert_eq!(md, expected);
    }

    #[test]
    fn empty_and_odd_input() {
        assert_eq!(to_markdown(&Value::Null), "");
        assert_eq!(to_markdown(&json!({ "type": "doc", "content": [] })), "");
        assert_eq!(
            to_markdown(
                &json!({ "type": "paragraph", "content": [{ "type": "text", "text": " a " , "marks": [{ "type": "strong" }] }] })
            ),
            " **a** "
        );
    }

    #[test]
    fn builds_adf_from_text() {
        let doc = from_text("Done in `abc123`, see [PR](https://git.example.com/pulls/1).\nNext line\n\n- one\n- **two**\n\n```\nlet x = 1;\n```");
        assert_eq!(
            doc,
            json!({ "type": "doc", "version": 1, "content": [
                { "type": "paragraph", "content": [
                    { "type": "text", "text": "Done in " },
                    { "type": "text", "text": "abc123", "marks": [{ "type": "code" }] },
                    { "type": "text", "text": ", see " },
                    { "type": "text", "text": "PR", "marks": [{ "type": "link", "attrs": { "href": "https://git.example.com/pulls/1" } }] },
                    { "type": "text", "text": "." },
                    { "type": "hardBreak" },
                    { "type": "text", "text": "Next line" }
                ]},
                { "type": "bulletList", "content": [
                    { "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "one" }] }] },
                    { "type": "listItem", "content": [{ "type": "paragraph", "content": [{ "type": "text", "text": "two", "marks": [{ "type": "strong" }] }] }] }
                ]},
                { "type": "codeBlock", "content": [{ "type": "text", "text": "let x = 1;" }] }
            ]})
        );
        // Round trip of the supported subset.
        let text = "# Title\n\nA *b* c\n\n1. x\n2. y\n\n> quoted";
        assert_eq!(to_markdown(&from_text(text)), text);
        // Unclosed markers stay literal.
        assert_eq!(to_markdown(&from_text("2 * 3 and `x")), "2 * 3 and `x");
    }
}

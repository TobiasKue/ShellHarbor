import { describe, expect, it } from "vitest";
import { pathsFromUriList, quotePath, quoteText, shellKind } from "./shellQuote";

describe("dropped paths for the shell", () => {
  it("leaves plain paths alone and escapes the rest", () => {
    expect(quotePath("/Users/a/shot.png", "zsh", false)).toBe("/Users/a/shot.png");
    expect(quotePath("/Users/a/My Shot (1).png", "zsh", false)).toBe("/Users/a/My\\ Shot\\ \\(1\\).png");
    expect(quotePath("/tmp/it's&$x", "claude", false)).toBe("/tmp/it\\'s\\&\\$x");
  });

  it("quotes literally for PowerShell, all apostrophe variants doubled", () => {
    expect(quotePath("C:\\Users\\a\\My Shot.png", "pwsh", true)).toBe("'C:\\Users\\a\\My Shot.png'");
    expect(quotePath("C:\\a\\$(Start-Process calc).png", null, true)).toBe("'C:\\a\\$(Start-Process calc).png'");
    expect(quotePath("C:\\x’; calc; #.png", "powershell.exe", true)).toBe("'C:\\x’’; calc; #.png'");
  });

  it("escapes backslash and quote for fish", () => {
    expect(quotePath("/tmp/a\\'; rm x; '", "fish", false)).toBe("'/tmp/a\\\\\\'; rm x; \\''");
  });

  it("refuses names cmd.exe would expand or that hold control characters", () => {
    expect(quotePath("C:\\a & b.txt", "cmd.exe", true)).toBe('"C:\\a & b.txt"');
    expect(quotePath("C:\\%PATH%.txt", "cmd.exe", true)).toBeNull();
    expect(quotePath("C:\\a!x!.txt", "cmd", true)).toBeNull();
    expect(quotePath("/tmp/a\x03rm -rf x\r.txt", "zsh", false)).toBeNull();
  });

  it("reads file URLs from a uri list", () => {
    expect(pathsFromUriList("# comment\r\nfile:///home/a/My%20File.txt\r\nhttps://x.org/\r\n")).toEqual([
      "/home/a/My File.txt",
    ]);
  });
});

describe("ticket text as one shell argument", () => {
  it("knows the shell from the process name", () => {
    expect(["-zsh", "/bin/bash", "fish", "PWSH.EXE", "C:\\Windows\\cmd.exe", "wsl", null].map(shellKind)).toEqual([
      "posix",
      "posix",
      "fish",
      "pwsh",
      "cmd",
      "unknown",
      "unknown",
    ]);
  });

  it("keeps normal titles as they are", () => {
    const title = "Fix login (SSO) for users, 50% faster: really?";
    expect(quoteText(title, "zsh")).toBe(`'${title}'`);
    expect(quoteText(title, "fish")).toBe(`'${title}'`);
    expect(quoteText(title, "pwsh")).toBe(`'${title}'`);
    expect(quoteText("Fix login (SSO) & logout", "cmd")).toBe('"Fix login (SSO) & logout"');
  });

  it("does not let PowerShell evaluate anything", () => {
    expect(quoteText("Fix $(Start-Process calc) `whoami`", "pwsh")).toBe("'Fix $(Start-Process calc) `whoami`'");
    expect(quoteText("x’; calc; #", "pwsh")).toBe("'x’’; calc; #'");
    expect(quoteText("a'‘’‚‛b", "pwsh")).toBe("'a''‘‘’’‚‚‛‛b'");
  });

  it("escapes backslash before a quote for fish", () => {
    expect(quoteText("x\\'; calc; #", "fish")).toBe("'x\\\\\\'; calc; #'");
  });

  it("drops what cmd.exe would expand", () => {
    expect(quoteText('a" & calc & "%PATH%!x!', "cmd")).toBe('"a & calc & PATHx"');
    expect(quoteText("dir\\", "cmd")).toBe('"dir\\\\"');
  });

  it("uses a form literal in every shell when the shell is unknown", () => {
    expect(quoteText('Fix $(calc) `x` "q" “a” %P% !1 \\ it’s', null)).toBe(`"Fix (calc) x 'q' 'a' P 1  it’s"`);
  });

  it("drops control characters, line breaks only for POSIX with keepLines", () => {
    expect(quoteText("a\x1b[2Jb\x07\x03c\x9bd", "zsh")).toBe("'a[2Jbcd'");
    expect(quoteText("one\r\ntwo", "zsh", true)).toBe("'one\ntwo'");
    expect(quoteText("one\r\ntwo\rthree", "zsh")).toBe("'one two three'");
    expect(quoteText("one\ntwo", "pwsh", true)).toBe("'one two'");
  });
});

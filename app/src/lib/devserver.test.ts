import { describe, expect, it } from "vitest";
import { DevUrlScanner, devUrlLabel, findDevUrls, stripAnsi } from "./devserver";

const urls = (text: string) => findDevUrls(stripAnsi(text)).map((u) => u.url);

describe("dev-server URLs", () => {
  it("reads the typical lines of common dev servers", () => {
    expect(urls("  ➜  Local:   http://localhost:5173/\n  ➜  Network: use --host to expose")).toEqual([
      "http://localhost:5173",
    ]);
    expect(urls("   - Local:        http://localhost:3000\n   - Network:      http://192.168.1.4:3000")).toEqual([
      "http://localhost:3000",
    ]);
    expect(
      urls(
        "** Angular Live Development Server is listening on localhost:4200, open your browser on http://localhost:4200/ **",
      ),
    ).toEqual(["http://localhost:4200"]);
    expect(
      urls(
        "info: Microsoft.Hosting.Lifetime[14]\n      Now listening on: https://localhost:7001\n      Now listening on: http://localhost:5000",
      ),
    ).toEqual(["https://localhost:7001", "http://localhost:5000"]);
    expect(urls("Starting development server at http://127.0.0.1:8000/\nQuit the server with CONTROL-C.")).toEqual([
      "http://127.0.0.1:8000",
    ]);
    expect(urls(" * Running on http://127.0.0.1:5000")).toEqual(["http://127.0.0.1:5000"]);
    expect(urls("Uvicorn running on http://0.0.0.0:8080 (Press CTRL+C to quit)")).toEqual(["http://localhost:8080"]);
    expect(urls("Listening on http://[::1]:4000")).toEqual(["http://[::1]:4000"]);
    expect(urls("serving at http://[::]:8081")).toEqual(["http://localhost:8081"]);
  });

  it("stops at escaped line ends in logged strings", () => {
    expect(findDevUrls('{"msg":"listening on http://localhost:8026/\\r\\n"}').map((u) => u.url)).toEqual([
      "http://localhost:8026",
    ]);
    expect(findDevUrls("url=http://localhost:8026/api\\n").map((u) => u.url)).toEqual(["http://localhost:8026/api"]);
  });

  it("keeps a path and drops trailing punctuation", () => {
    expect(urls("Open http://localhost:8888/lab?token=abc123.")).toEqual(["http://localhost:8888/lab?token=abc123"]);
    expect(urls("(see http://localhost:6006/)")).toEqual(["http://localhost:6006"]);
  });

  it("strips colors, also inside the URL", () => {
    expect(
      urls("\x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m"),
    ).toEqual(["http://localhost:5173"]);
    expect(urls("\x1b]8;;http://localhost:3000\x07link\x1b]8;;\x07 http://localhost:3001")).toEqual([
      "http://localhost:3001",
    ]);
  });

  it("ignores URLs without port, remote hosts and other schemes", () => {
    expect(urls("see http://localhost/ and https://example.com:8080 and ws://localhost:24678")).toEqual([]);
    expect(urls("postgres at localhost:5432")).toEqual([]);
    expect(urls("http://localhost:99999")).toEqual([]);
  });

  it("reports each port once", () => {
    expect(urls("http://localhost:5173/ http://127.0.0.1:5173/x")).toEqual(["http://localhost:5173"]);
  });

  it("labels for chips", () => {
    expect(devUrlLabel("http://localhost:5173/app")).toBe("localhost:5173");
    expect(devUrlLabel("https://localhost:7001")).toBe("https://localhost:7001");
  });
});

describe("streaming scanner", () => {
  it("waits for the end of the line, so a URL split across chunks is read whole", () => {
    const s = new DevUrlScanner();
    expect(s.feed("  Local:   http://localhost:51")).toEqual([]);
    expect(s.feed("73/\r\n")).toEqual([{ url: "http://localhost:5173", port: 5173 }]);
  });

  it("does not parse chunks without a loopback host and forgets finished lines", () => {
    const s = new DevUrlScanner();
    expect(s.feed("compiling…\nhttp://local")).toEqual([]);
    expect(s.feed("host:3000\n")).toEqual([{ url: "http://localhost:3000", port: 3000 }]);
    expect(s.feed("done\n")).toEqual([]);
  });

  it("finds URLs in a whole scrollback replay", () => {
    const s = new DevUrlScanner();
    const replay = "$ npm run dev\r\n\r\n  VITE v5  ready\r\n\r\n  ➜  Local:   http://localhost:5173/\r\n$ ";
    expect(s.feed(replay).map((u) => u.port)).toEqual([5173]);
  });

  it("keeps the unfinished line bounded", () => {
    const s = new DevUrlScanner();
    s.feed("x".repeat(100_000));
    expect(s.feed(" http://localhost:4000\n")).toEqual([{ url: "http://localhost:4000", port: 4000 }]);
  });
});

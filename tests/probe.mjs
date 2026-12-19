
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const html = readFileSync(`${ROOT}/client/index.html`, "utf8");
const dom = new JSDOM(html, {
  url: "http://127.0.0.1:8080/",
  runScripts: "dangerously",
  pretendToBeVisual: true,
  beforeParse(window) {
    window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    window.fetch = () => Promise.reject(new Error("stub-not-ready"));
  },
});
await new Promise(r => setTimeout(r, 400));
try {
  console.log("S:", dom.window.eval("typeof S"), "| send:", dom.window.eval("typeof send"), "| loadSession:", dom.window.eval("typeof loadSession"));
  console.log("BUILD:", dom.window.eval("typeof BUILD !== 'undefined' ? BUILD : 'n/a'"));
} catch (e) {
  console.log("eval failed:", e.message);
}
dom.window.close();

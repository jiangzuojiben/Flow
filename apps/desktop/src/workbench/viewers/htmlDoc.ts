import type { ColorScheme } from "../appearance";

export function htmlVisualThemeVars(scheme: ColorScheme): Record<string, string> {
  if (scheme === "light") {
    return {
      "--flow-bg": "#ffffff",
      "--flow-surface": "#f6f7f9",
      "--flow-elevated": "#eef1f6",
      "--flow-text": "#1f2937",
      "--flow-muted": "#576173",
      "--flow-border": "#d0d7e2",
      "--flow-accent": "#2065b7",
      "--flow-danger": "#ae2636",
      "--flow-warning": "#805209",
      "--flow-success": "#15803d",
      "--canvas": "#ffffff",
      "--surface": "#f6f7f9",
      "--text": "#20242b",
      "--body": "#27303c",
      "--muted": "#505967",
      "--line": "rgba(38, 57, 88, 0.11)",
      "--border": "#c6cdd7",
      "--accent": "#2065b7",
      "--link": "#1456a4",
      "--danger": "#ae2636",
      "--warning": "#805209",
    };
  }
  return {
    "--flow-bg": "#151515",
    "--flow-surface": "#1d1f24",
    "--flow-elevated": "#262931",
    "--flow-text": "#e6e8ec",
    "--flow-muted": "#a6acb8",
    "--flow-border": "#363b45",
    "--flow-accent": "#78adf3",
    "--flow-danger": "#ff9692",
    "--flow-warning": "#edbd61",
    "--flow-success": "#34d399",
    "--canvas": "#151515",
    "--surface": "#1b1b1b",
    "--text": "#f0f0f0",
    "--body": "#dfdfdf",
    "--muted": "#b3b3b3",
    "--line": "rgba(255, 255, 255, 0.08)",
    "--border": "#464646",
    "--accent": "#78adf3",
    "--link": "#95c2f9",
    "--danger": "#ff9692",
    "--warning": "#edbd61",
  };
}

export function buildSandboxedHtmlDoc(rawHtml: string, scheme: ColorScheme, frameId: string): string {
  const vars = htmlVisualThemeVars(scheme);
  const cssDecls = Object.entries(vars).map(([k, v]) => `${k}:${v};`).join("");
  const safeId = JSON.stringify(frameId);
  const themeTag = `<style data-flow-theme>:root{color-scheme:${scheme};${cssDecls}}html{background:var(--flow-bg);color:var(--flow-text);font-family:"Geist Variable","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;}body{margin:0;box-sizing:border-box;}</style>`;
  const bridgeScript = `<script data-flow-bridge>(function(){var id=${safeId};function applyTheme(t,v){var r=document.documentElement;r.dataset.theme=t;r.style.colorScheme=t;if(v){for(var k in v){r.style.setProperty(k,v[k]);}}}function reportHeight(){try{var b=document.body,e=document.documentElement;var h=Math.max(b?b.scrollHeight:0,e?e.scrollHeight:0,b?Math.ceil(b.getBoundingClientRect().height):0);if(h>0)window.parent.postMessage({type:"flow-visual-resize",id:id,height:h},"*");}catch(_){}}window.addEventListener("message",function(ev){var d=ev&&ev.data;if(d&&d.type==="flow-visual-theme"&&d.id===id){applyTheme(d.theme,d.vars);reportHeight();}});var timer=0;function schedule(){clearTimeout(timer);timer=setTimeout(reportHeight,32);}if(typeof ResizeObserver!=="undefined"){var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);}if(typeof MutationObserver!=="undefined"){var mo=new MutationObserver(schedule);mo.observe(document.documentElement,{subtree:true,childList:true,attributes:true});}window.addEventListener("load",reportHeight);document.addEventListener("DOMContentLoaded",reportHeight);if(document.fonts&&document.fonts.ready){document.fonts.ready.then(reportHeight);}setTimeout(reportHeight,60);})();<\/script>`;
  const injection = themeTag + bridgeScript;
  if (/<head[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head([^>]*)>/i, (_, attrs: string) => `<head${attrs}>${injection}`);
  }
  if (/<html[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<html([^>]*)>/i, (_, attrs: string) => `<html${attrs}><head>${injection}</head>`);
  }
  return `<!doctype html><html data-theme="${scheme}"><head><meta charset="utf-8">${injection}</head><body>${rawHtml}</body></html>`;
}

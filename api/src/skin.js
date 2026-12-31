/**
 * SKIN-WAVE3 — certified LWT Store-Skin `green-craft/sage-cream` for focusbro.net.
 * One module owns the skin id, the zero-CDN `humanist` font stack, the two
 * palettes (Paper = sage-cream, Dark = chrome-blue), the tiny theme script
 * served at /skin-theme.js, and the stamp applied to every HTML response.
 * No external font host is referenced anywhere (privacy + CSP).
 */
export const SKIN_ID = 'green-craft/sage-cream';

export const FONT_HEADING = '"Gill Sans","Gill Sans MT","Trebuchet MS",Candara,sans-serif';
export const FONT_BODY = '"Gill Sans","Gill Sans MT",Calibri,sans-serif';

export const PAPER = {
  bg: '#f5f4ec', surface: '#e8ebdc', ink: '#20291f', muted: '#4f5a49', line: '#d3d8c2',
  brand: '#3e5c3a', brandInk: '#ffffff', accent: '#c58a3a', accentInk: '#1d1405',
};
/** Foreground semantic tokens for light Paper surfaces (dark enough for AA on bg, surface and tints). */
export const PAPER_SEMANTIC = {
  success: '#1e5e3a', 'success-light': '#1e5e3a', 'warn-light': '#8a4710', 'danger-light': '#9b2c22',
  'blue-light': '#2a5588', teal: '#1d6456', purple: '#54429e',
};
export const DARK = {
  bg: '#0e1621', surface: '#162334', ink: '#eef3f9', muted: '#aebccd', line: '#27384d',
  brand: '#4aaeff', brandInk: '#06101a', accent: '#ffcf4a', accentInk: '#1a1400',
};

/** Shared shell-page tokens for one palette (names match page-shell.js CSS). */
const semanticVars = (dark) => (dark ? '' : Object.entries(PAPER_SEMANTIC).map(([k, v]) => `--${k}:${v};`).join(''));
const shellVars = (p, dark) => `--bg:${p.bg};--bg-secondary:${p.bg};--bg-card:${p.surface};--bg-card-hover:${p.line};`
  + `--border:${p.line};--border-light:${p.line};--text:${p.ink};--text-muted:${p.muted};--text-dim:${p.muted};`
  + `--primary:${p.brand};--primary-light:${p.brand};--primary-dim:${p.line};--on-accent:${dark ? p.accentInk : p.brandInk};`
  + semanticVars(dark) + `color-scheme:${dark ? 'dark' : 'light'};`;

/** Palette + theme-mode CSS for shell pages: Dark default, System follows the device, Paper explicit. */
export const SHELL_SKIN_CSS = `:root{${shellVars(DARK, true)}--font:${FONT_BODY};--font-display:${FONT_HEADING};}
h1,h2,h3{font-family:var(--font-display);}
@media (prefers-color-scheme: light){:root:not([data-theme="dark"]){${shellVars(PAPER, false)}}}
:root[data-theme="paper"]{${shellVars(PAPER, false)}}
.skin-theme{display:flex;gap:6px;margin:8px 0;font-size:13px;}
.skin-theme button{padding:4px 10px;min-height:32px;background:var(--bg-card);color:var(--text);border:1px solid var(--border);}
.skin-theme button[aria-pressed="true"]{border-color:var(--primary);font-weight:700;}`;

/** Served at /skin-theme.js. Pref lives in localStorage fb_theme: system | light (Paper) | dark. */
export const SKIN_THEME_SCRIPT = `(function(){
var d=document,r=d.documentElement,K='fb_theme';
function get(){try{var v=localStorage.getItem(K);return v==='light'||v==='dark'?v:'system';}catch(e){return 'system';}}
function apply(m){
  var light=m==='light'||(m==='system'&&window.matchMedia&&window.matchMedia('(prefers-color-scheme: light)').matches);
  if(m==='system')r.removeAttribute('data-theme');else r.setAttribute('data-theme',m==='light'?'paper':'dark');
  if(d.getElementById('themeToggle'))d.body.dataset.theme=light?'light':'dark';
}
function mount(){
  apply(get());
  if(d.getElementById('themeToggle')||d.querySelector('.skin-theme'))return;
  var box=d.createElement('div');box.className='skin-theme';box.setAttribute('role','group');box.setAttribute('aria-label','Theme');
  [['system','System'],['light','Paper'],['dark','Dark']].forEach(function(o){
    var b=d.createElement('button');b.type='button';b.textContent=o[1];b.setAttribute('data-theme-mode',o[0]);
    b.addEventListener('click',function(){try{localStorage.setItem(K,o[0]);}catch(e){}apply(o[0]);sync();});
    box.appendChild(b);
  });
  function sync(){var m=get();Array.prototype.forEach.call(box.children,function(b){b.setAttribute('aria-pressed',String(b.getAttribute('data-theme-mode')===m));});}
  sync();d.body.insertBefore(box,d.body.firstChild);
}
if(d.readyState==='loading')d.addEventListener('DOMContentLoaded',mount);else mount();
})();`;

const SKIN_SCRIPT_TAG = '<script src="/skin-theme.js" defer></script>';

/** Idempotently stamp data-skin on <html> and load the theme script in <head>. */
export function stampSkin(html) {
  let out = html;
  if (!/<html[^>]*\sdata-skin=/i.test(out)) out = out.replace(/<html(?=[\s>])/i, `<html data-skin="${SKIN_ID}"`);
  if (!out.includes('/skin-theme.js') && /<\/head>/i.test(out)) out = out.replace(/<\/head>/i, `${SKIN_SCRIPT_TAG}</head>`);
  return out;
}

const lin = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
const lum = (hex) => { const n = parseInt(hex.slice(1), 16); return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255); };
/** WCAG 2.1 contrast ratio between two #rrggbb colours. */
export function contrast(a, b) { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); }
